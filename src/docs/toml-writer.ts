import { DocsConfigError } from "./errors.js";
import {
  detectEol,
  isPlainObject,
  planChanges,
  withEol,
  type ApplyOptions,
  type ApplyResult,
  type ServerEntry,
} from "./merge.js";

export const CODEX_BEGIN_MARKER = "# BEGIN @epicscrum/agent-framework (managed — do not edit)";
export const CODEX_END_MARKER = "# END @epicscrum/agent-framework";

const TABLE_NAME = String.raw`(?:"([^"]+)"|([A-Za-z0-9_-]+))`;
const OWN_TABLE_HEADER = new RegExp(String.raw`^\[mcp_servers\.${TABLE_NAME}\]\s*(?:#.*)?$`);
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
