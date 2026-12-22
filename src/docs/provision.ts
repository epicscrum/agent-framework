import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DocsConfig } from "../schemas.js";
import { readProjectDependencies, resolveDocsProviders } from "./detect.js";
import {
  applyHarnessTarget,
  buildServerEntries,
  resolveHarnessTargets,
  targetForFile,
  type ApplyResult,
  type ConflictReason,
  type HarnessTarget,
} from "./harnesses.js";
import {
  getMcpOwnership,
  readSyncManifest,
  setMcpOwnership,
  writeSyncManifest,
} from "./manifest.js";
import type { DocsProviderId } from "./providers.js";
import {
  DOCS_RULES_PATH,
  docsAgentsLines,
  planClaudeMd,
  renderDocsRules,
  type ClaudeMdAction,
} from "./rules.js";

export interface ProvisionOptions {
  readonly cwd: string;
  /** The config's `docs` section. `undefined` means disabled: entries we previously wrote are removed. */
  readonly docs: DocsConfig | undefined;
  /** Package version stamped into managed-block headers. */
  readonly version: string;
  /** Overwrite or remove entries even when they were edited or are not ours. */
  readonly force?: boolean;
}

export interface ProvisionReport {
  readonly providers: readonly DocsProviderId[];
  /** Config files that were created or modified. */
  readonly written: readonly string[];
  /** Human-readable problems that did not stop the run. */
  readonly warnings: readonly string[];
  /** Lines to add to the AGENTS.md managed block. Empty when no docs servers are active. */
  readonly agentsLines: readonly string[];
  /** One-time follow-up steps the framework does not run itself. */
  readonly hints: readonly string[];
  readonly claudeMd: ClaudeMdAction;
}

const CONFLICT_TEXT: Readonly<Record<ConflictReason, string>> = {
  "unowned-entry-exists":
    "an entry with this name already exists and was not written by agent-framework; left unchanged (use --force to overwrite)",
  "owned-entry-modified":
    "this entry was edited after agent-framework wrote it; left unchanged (use --force to overwrite or remove)",
};

function readTextOrNull(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

interface PlannedWrite {
  readonly target: HarnessTarget;
  readonly result: ApplyResult;
}

/**
 * Brings every harness config, the rules file, the CLAUDE.md import and the ownership manifest in
 * line with `docs`. Everything is planned before anything is written, so a malformed config file
 * aborts the whole run without leaving partial output behind.
 *
 * With `docs` undefined and nothing previously owned this does nothing at all, which keeps repos
 * that never opted in exactly as they were.
 */
export function provisionDocs(options: ProvisionOptions): ProvisionReport {
  const { cwd, docs, version, force = false } = options;

  const providers = resolveDocsProviders(docs, readProjectDependencies(cwd));
  const targets = docs ? resolveHarnessTargets(docs.harnesses) : [];
  // Servers are only useful when at least one harness will load them.
  const active = providers.length > 0 && targets.length > 0;
  const wanted = active ? providers : [];

  const manifest = readSyncManifest(cwd);
  const previous = getMcpOwnership(manifest);

  const planned: PlannedWrite[] = [];
  const nextOwnership: Record<string, Readonly<Record<string, string>>> = {};
  const warnings: string[] = [];
  const hints: string[] = [];
  const handled = new Set<string>();

  for (const target of targets) {
    handled.add(target.file);
    const built = buildServerEntries(target.format, wanted);
    const result = applyHarnessTarget(target, readTextOrNull(resolve(cwd, target.file)), built.entries, {
      previous: previous[target.file],
      force,
    });
    planned.push({ target, result });
    nextOwnership[target.file] = result.owned;
    for (const skip of built.skipped) {
      warnings.push(`${target.file}: ${skip.provider} skipped (${skip.reason})`);
    }
  }

  // Harnesses disabled since the last run: remove only what we previously wrote there.
  for (const [file, names] of Object.entries(previous)) {
    if (handled.has(file)) continue;
    const target = targetForFile(file);
    const existing = target ? readTextOrNull(resolve(cwd, file)) : null;
    if (!target || existing === null) {
      if (!target) nextOwnership[file] = names; // Unknown file in the manifest: keep the record, never touch it.
      continue;
    }
    const result = applyHarnessTarget(target, existing, {}, { previous: names, force });
    planned.push({ target, result });
    nextOwnership[file] = result.owned;
  }

  for (const { target, result } of planned) {
    for (const conflict of result.conflicts) {
      warnings.push(`${target.file}: "${conflict.name}" ${CONFLICT_TEXT[conflict.reason]}`);
    }
  }

  const harnesses = docs?.harnesses ?? [];
  const claudePath = resolve(cwd, "CLAUDE.md");
  const claude = planClaudeMd(readTextOrNull(claudePath), version, active && harnesses.includes("claude-code"));

  const rulesPath = resolve(cwd, DOCS_RULES_PATH);
  const rulesText = active ? renderDocsRules(providers, harnesses) : null;

  // ---- apply ----
  const written: string[] = [];
  for (const { target, result } of planned) {
    if (!result.changed) continue;
    writeText(resolve(cwd, target.file), result.text);
    written.push(target.file);
  }

  if (rulesText !== null) {
    if (readTextOrNull(rulesPath) !== rulesText) writeText(rulesPath, rulesText);
  } else if (existsSync(rulesPath)) {
    rmSync(rulesPath);
  }

  if (claude.text !== null) writeText(claudePath, claude.text);

  writeSyncManifest(cwd, setMcpOwnership(manifest, nextOwnership));

  if (docs && providers.length > 0 && targets.length === 0) {
    hints.push('docs.harnesses is empty, so no MCP config was written. Add harnesses, for example "claude-code" or "antigravity-cli".');
  }
  if (active) hints.push(...buildHints(providers, harnesses));

  return {
    providers: wanted,
    written,
    warnings,
    agentsLines: active ? docsAgentsLines() : [],
    hints,
    claudeMd: claude.action,
  };
}

function buildHints(providers: readonly DocsProviderId[], harnesses: readonly string[]): string[] {
  const hints: string[] = [];
  if (harnesses.includes("claude-code")) {
    hints.push("Claude Code asks you to approve project MCP servers from .mcp.json once. Run /mcp in a session, and do this before any unattended run.");
  }
  if (harnesses.includes("antigravity-cli")) {
    hints.push("Antigravity CLI ignores workspace MCP config until the workspace is trusted.");
  }
  if (harnesses.includes("codex")) {
    hints.push("Codex loads project .codex/config.toml only for trusted projects.");
  }
  if (providers.includes("context7")) {
    hints.push("Set CONTEXT7_API_KEY in your environment. The key is never written to any file.");
  }
  if (providers.includes("gemini-api")) {
    hints.push("Optional Gemini Agent Skills (not installed by this tool): npx skills add google-gemini/gemini-skills --skill gemini-api-dev");
    if (harnesses.includes("antigravity-cli")) {
      hints.push("Antigravity plugin option: agy plugin install https://github.com/google-gemini/gemini-skills");
    }
  }
  return hints;
}
