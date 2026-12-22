import { DocsConfigError } from "./errors.js";
import { sha256Hex, stableStringify } from "./fingerprint.js";
import {
  DOCS_HARNESS_IDS,
  DOCS_PROVIDERS,
  type DocsHarnessId,
  type DocsProviderId,
} from "./providers.js";

/**
 * Pure per-harness writers (EPIC-AF-005 Subtask 4).
 *
 * Every function maps (existing file text | null, desired entries, previous ownership) to the
 * next file text. Nothing here touches the filesystem, so the merge rules are unit-testable.
 *
 * Merge rules:
 *  - Entries the framework does not own are never modified or removed.
 *  - An entry is "owned" when its recorded hash matches what is currently on disk.
 *  - A same-name entry that is not owned, or an owned entry the user edited, is a conflict:
 *    it is left untouched and reported, unless `force` is set.
 *  - If nothing needs to change the original text is returned byte-for-byte.
 */

export type ServerEntry = Readonly<Record<string, unknown>>;

export type HarnessFormat = "mcp-json" | "antigravity-json" | "gemini-json" | "codex-toml";

export interface HarnessTarget {
  /** Project-relative path, always with forward slashes. */
  readonly file: string;
  readonly format: HarnessFormat;
  readonly harnesses: readonly DocsHarnessId[];
}

const TARGET_BY_HARNESS: Readonly<
  Record<DocsHarnessId, { readonly file: string; readonly format: HarnessFormat }>
> = Object.freeze({
  "claude-code": { file: ".mcp.json", format: "mcp-json" },
  // VS Code (Copilot) natively reads the same root .mcp.json; .vscode/mcp.json is deprecated.
  vscode: { file: ".mcp.json", format: "mcp-json" },
  "antigravity-cli": { file: ".agents/mcp_config.json", format: "antigravity-json" },
  "gemini-cli": { file: ".gemini/settings.json", format: "gemini-json" },
  codex: { file: ".codex/config.toml", format: "codex-toml" },
});

/** One target per distinct file, so harnesses that share a config are written once. */
export function resolveHarnessTargets(harnesses: readonly DocsHarnessId[]): HarnessTarget[] {
  const byFile = new Map<string, { format: HarnessFormat; harnesses: DocsHarnessId[] }>();
  for (const id of DOCS_HARNESS_IDS) {
    if (!harnesses.includes(id)) continue;
    const { file, format } = TARGET_BY_HARNESS[id];
    const existing = byFile.get(file);
    if (existing) existing.harnesses.push(id);
    else byFile.set(file, { format, harnesses: [id] });
  }
  return [...byFile.entries()].map(([file, v]) => ({ file, format: v.format, harnesses: v.harnesses }));
}

/** The target for a known config file, used to clean up entries when a harness is later disabled. */
export function targetForFile(file: string): HarnessTarget | undefined {
  for (const id of DOCS_HARNESS_IDS) {
    if (TARGET_BY_HARNESS[id].file === file) {
      return { file, format: TARGET_BY_HARNESS[id].format, harnesses: [] };
    }
  }
  return undefined;
}

export interface SkippedProvider {
  readonly provider: DocsProviderId;
  readonly reason: string;
}

export interface BuiltEntries {
  /** Server name → harness-specific entry, in registry order. */
  readonly entries: Readonly<Record<string, ServerEntry>>;
  readonly skipped: readonly SkippedProvider[];
}

/** Builds the entry for each provider in the shape the target harness expects. Never contains a secret value. */
export function buildServerEntries(
  format: HarnessFormat,
  providers: readonly DocsProviderId[]
): BuiltEntries {
  const entries: Record<string, ServerEntry> = {};
  const skipped: SkippedProvider[] = [];

  for (const id of providers) {
    const provider = DOCS_PROVIDERS[id];
    const auth = provider.auth;

    switch (format) {
      case "mcp-json": {
        const entry: Record<string, unknown> = { type: "http", url: provider.url };
        if (auth.kind === "env-header") entry.headers = { [auth.header]: `\${${auth.envVar}}` };
        entries[provider.serverName] = entry;
        break;
      }
      case "codex-toml": {
        const entry: Record<string, unknown> = { url: provider.url };
        if (auth.kind === "env-header") entry.env_http_headers = { [auth.header]: auth.envVar };
        entries[provider.serverName] = entry;
        break;
      }
      case "antigravity-json":
      case "gemini-json": {
        if (auth.kind === "env-header") {
          skipped.push({
            provider: id,
            reason: "header environment-variable expansion is not documented for this harness",
          });
          break;
        }
        entries[provider.serverName] =
          format === "antigravity-json" ? { serverUrl: provider.url } : { httpUrl: provider.url };
        break;
      }
    }
  }
  return { entries, skipped };
}

export type ConflictReason = "unowned-entry-exists" | "owned-entry-modified";

export interface DocsConflict {
  readonly name: string;
  readonly reason: ConflictReason;
}

export interface ApplyOptions {
  /** Project-relative file path, used in error messages. */
  readonly file: string;
  /** Server name → sha256 of the fingerprint we last wrote, from the sync manifest. */
  readonly previous?: Readonly<Record<string, string>>;
  /** Overwrite or remove entries even when they were modified or are not ours. */
  readonly force?: boolean;
}

export interface ApplyResult {
  readonly text: string;
  readonly changed: boolean;
  /** Ownership to record after this write: server name → sha256 of its fingerprint. */
  readonly owned: Readonly<Record<string, string>>;
  readonly conflicts: readonly DocsConflict[];
  /** Entry names that were (or, for a dry run, would be) added or rewritten. */
  readonly updated: readonly string[];
  /** Entry names that were (or would be) removed. */
  readonly removed: readonly string[];
}

interface Plan {
  readonly set: string[];
  readonly remove: string[];
  readonly owned: Record<string, string>;
  readonly conflicts: DocsConflict[];
}

function planChanges(input: {
  readonly desired: Readonly<Record<string, string>>;
  readonly previous: Readonly<Record<string, string>>;
  readonly current: (name: string) => string | undefined;
  readonly force: boolean;
  /** Names that exist outside anything we can safely replace (for example foreign TOML tables). */
  readonly locked?: (name: string) => boolean;
}): Plan {
  const { desired, previous, current, force, locked } = input;
  const plan: Plan = { set: [], remove: [], owned: {}, conflicts: [] };

  for (const [name, want] of Object.entries(desired)) {
    if (locked?.(name)) {
      plan.conflicts.push({ name, reason: "unowned-entry-exists" });
      continue;
    }
    const wantHash = sha256Hex(want);
    const cur = current(name);
    if (cur === undefined) {
      plan.set.push(name);
      plan.owned[name] = wantHash;
    } else if (cur === want) {
      plan.owned[name] = wantHash; // Already correct: adopt without touching the file.
    } else {
      const prev = previous[name];
      if (force || (prev !== undefined && prev === sha256Hex(cur))) {
        plan.set.push(name);
        plan.owned[name] = wantHash;
      } else {
        plan.conflicts.push({
          name,
          reason: prev !== undefined ? "owned-entry-modified" : "unowned-entry-exists",
        });
        if (prev !== undefined) plan.owned[name] = prev;
      }
    }
  }

  for (const [name, prev] of Object.entries(previous)) {
    if (name in desired) continue;
    const cur = current(name);
    if (cur === undefined) continue; // Already gone.
    if (force || sha256Hex(cur) === prev) plan.remove.push(name);
    else {
      plan.conflicts.push({ name, reason: "owned-entry-modified" });
      plan.owned[name] = prev;
    }
  }
  return plan;
}

const detectEol = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");
const withEol = (text: string, eol: string): string => (eol === "\n" ? text : text.replace(/\n/g, eol));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Writer for JSON harness files that keep servers under a top-level `mcpServers` object. */
export function applyJsonServers(
  existingText: string | null,
  entries: Readonly<Record<string, ServerEntry>>,
  options: ApplyOptions
): ApplyResult {
  const { file, previous = {}, force = false } = options;
  const SERVERS_KEY = "mcpServers";

  const source = existingText?.replace(/^\uFEFF/, "") ?? "";
  let root: Record<string, unknown> = {};
  if (source.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new DocsConfigError(file, `is not valid JSON, refusing to modify it (${(error as Error).message})`);
    }
    if (!isPlainObject(parsed)) throw new DocsConfigError(file, "must contain a JSON object at the top level");
    root = parsed;
  }

  const serversValue = root[SERVERS_KEY];
  if (serversValue !== undefined && !isPlainObject(serversValue)) {
    throw new DocsConfigError(file, `"${SERVERS_KEY}" must be an object`);
  }
  const servers: Record<string, unknown> = serversValue ?? {};

  const desired = Object.fromEntries(Object.entries(entries).map(([n, e]) => [n, stableStringify(e)]));
  const plan = planChanges({
    desired,
    previous,
    force,
    current: (name) => (name in servers ? stableStringify(servers[name]) : undefined),
  });

  if (plan.set.length === 0 && plan.remove.length === 0) {
    return { text: existingText ?? "", changed: false, owned: plan.owned, conflicts: plan.conflicts, updated: plan.set, removed: plan.remove };
  }

  for (const name of plan.remove) delete servers[name];
  for (const name of plan.set) servers[name] = { ...entries[name] };
  root[SERVERS_KEY] = servers;

  const eol = detectEol(source);
  const text = withEol(`${JSON.stringify(root, null, 2)}\n`, eol);
  return { text, changed: true, owned: plan.owned, conflicts: plan.conflicts, updated: plan.set, removed: plan.remove };
}

export const CODEX_BEGIN_MARKER = "# BEGIN @epicscrum/agent-framework (managed — do not edit)";
export const CODEX_END_MARKER = "# END @epicscrum/agent-framework";

const TABLE_NAME = String.raw`(?:"([^"]+)"|([A-Za-z0-9_-]+))`;
const OWN_TABLE_HEADER = new RegExp(String.raw`^\[mcp_servers\.${TABLE_NAME}\]\s*$`);
const ANY_TABLE_HEADER = new RegExp(String.raw`^\s*\[\s*mcp_servers\.${TABLE_NAME}\s*[\].]`);

const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));

function tomlValue(value: unknown, file: string): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (isPlainObject(value)) {
    const pairs = Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v, file)}`);
    return `{ ${pairs.join(", ")} }`;
  }
  throw new DocsConfigError(file, "unsupported TOML value in a docs entry");
}

function renderTomlEntry(name: string, entry: ServerEntry, file: string): string {
  const keys = Object.keys(entry).sort((a, b) => (a === "url" ? -1 : b === "url" ? 1 : a.localeCompare(b)));
  const lines = [`[mcp_servers.${tomlKey(name)}]`];
  for (const key of keys) lines.push(`${tomlKey(key)} = ${tomlValue(entry[key], file)}`);
  return lines.join("\n");
}

/** Writer for `.codex/config.toml`. Entries live in one marker-delimited block; the rest of the file is untouched. */
export function applyCodexToml(
  existingText: string | null,
  entries: Readonly<Record<string, ServerEntry>>,
  options: ApplyOptions
): ApplyResult {
  const { file, previous = {}, force = false } = options;
  const source = existingText ?? "";
  const eol = detectEol(source);
  const lines = source === "" ? [] : source.split(/\r?\n/);

  const begin = lines.findIndex((l) => l.trim() === CODEX_BEGIN_MARKER);
  const end = begin >= 0 ? lines.findIndex((l, i) => i > begin && l.trim() === CODEX_END_MARKER) : -1;
  if (begin >= 0 && end < 0) {
    throw new DocsConfigError(file, `found "${CODEX_BEGIN_MARKER}" without a matching END marker`);
  }

  const outside = begin >= 0 ? [...lines.slice(0, begin), ...lines.slice(end + 1)] : lines;
  const blockLines = begin >= 0 ? lines.slice(begin + 1, end) : [];

  const foreign = new Set<string>();
  for (const line of outside) {
    const match = ANY_TABLE_HEADER.exec(line);
    if (match) foreign.add(match[1] ?? match[2]);
  }

  const owned = new Map<string, string>();
  let currentName: string | undefined;
  let buffer: string[] = [];
  const flush = (): void => {
    if (currentName !== undefined) owned.set(currentName, buffer.join("\n").trim());
  };
  for (const line of blockLines) {
    const match = OWN_TABLE_HEADER.exec(line.trim());
    if (match) {
      flush();
      currentName = match[1] ?? match[2];
      buffer = [line.trim()];
    } else if (currentName !== undefined) {
      buffer.push(line);
    }
  }
  flush();

  const rendered = Object.fromEntries(
    Object.entries(entries).map(([name, entry]) => [name, renderTomlEntry(name, entry, file)])
  );
  const plan = planChanges({
    desired: rendered,
    previous,
    force,
    current: (name) => owned.get(name),
    locked: (name) => foreign.has(name),
  });

  if (plan.set.length === 0 && plan.remove.length === 0) {
    return { text: existingText ?? "", changed: false, owned: plan.owned, conflicts: plan.conflicts, updated: plan.set, removed: plan.remove };
  }

  for (const name of plan.remove) owned.delete(name);
  for (const name of plan.set) owned.set(name, rendered[name]);

  const bodies = [...owned.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, body]) => body);
  const block = bodies.length > 0 ? [CODEX_BEGIN_MARKER, bodies.join("\n\n"), CODEX_END_MARKER].join("\n") : "";

  let text: string;
  if (begin >= 0) {
    const before = lines.slice(0, begin).join("\n").replace(/\s+$/, "");
    const after = lines.slice(end + 1).join("\n").replace(/^\s+/, "");
    text = [before, block, after].filter((part) => part !== "").join("\n\n");
  } else {
    text = [source.replace(/\s+$/, ""), block].filter((part) => part !== "").join("\n\n");
  }
  return {
    text: text === "" ? "" : withEol(`${text}\n`, eol),
    changed: true,
    owned: plan.owned,
    conflicts: plan.conflicts,
    updated: plan.set,
    removed: plan.remove,
  };
}

/** Dispatches to the writer for a target's format. */
export function applyHarnessTarget(
  target: HarnessTarget,
  existingText: string | null,
  entries: Readonly<Record<string, ServerEntry>>,
  options: Omit<ApplyOptions, "file"> = {}
): ApplyResult {
  const full: ApplyOptions = { ...options, file: target.file };
  return target.format === "codex-toml"
    ? applyCodexToml(existingText, entries, full)
    : applyJsonServers(existingText, entries, full);
}
