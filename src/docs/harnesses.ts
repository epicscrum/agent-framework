import { applyCodexToml } from "./toml-writer.js";
import { applyJsonServers } from "./json-writer.js";
import type { ApplyOptions, ApplyResult, ServerEntry } from "./merge.js";
import {
  DOCS_HARNESS_IDS,
  DOCS_PROVIDERS,
  type DocsHarnessId,
  type DocsProviderId,
} from "./providers.js";

export type { ApplyOptions, ApplyResult, ConflictReason, DocsConflict, ServerEntry } from "./merge.js";
export { applyJsonServers } from "./json-writer.js";
export { applyCodexToml, CODEX_BEGIN_MARKER, CODEX_END_MARKER } from "./toml-writer.js";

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
