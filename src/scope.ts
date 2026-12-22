import { spawnSync } from "node:child_process";
import { matchesAny } from "./glob.js";
import { modeRank, type AgentFrameworkConfig, type ModeId } from "./schemas.js";

export class GitError extends Error {
  override readonly name = "GitError";
}

/** Runs git with an argument array (never a shell) and returns stdout. Throws `GitError` on a non-zero exit. */
export function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new GitError(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new GitError(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || `exit ${result.status}`).trim()}`);
  }
  return result.stdout;
}

/** Like `git` but returns null instead of throwing, for probes such as "is this an ancestor". */
export function gitOrNull(cwd: string, args: readonly string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export type ChangeSource = "committed" | "staged" | "unstaged" | "untracked";

export interface ChangedFile {
  readonly path: string;
  /** `A`, `M`, `D`, `T`, `U`, or `?` for untracked. With --no-renames a rename is a `D` plus an `A`. */
  readonly status: string;
  readonly sources: readonly ChangeSource[];
}

/** Parses `git diff --name-status -z --no-renames`: `STATUS NUL path NUL` repeated. */
export function parseNameStatusZ(output: string): { status: string; path: string }[] {
  const parts = output.split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === "") continue;
    entries.push({ status: parts[i], path: parts[i + 1] });
  }
  return entries;
}

/** Parses `git ls-files -z`: paths separated by NUL. */
export const parsePathsZ = (output: string): string[] => output.split("\0").filter((path) => path !== "");

/**
 * Every path that differs from `baseSha`: committed on the branch (`base...HEAD`), staged, unstaged
 * and untracked. Renames are reported as a delete plus an add so the old path is checked too.
 * Paths are NUL-delimited, so spaces, quotes and non-ASCII names survive intact.
 */
export function collectChangedFiles(cwd: string, baseSha: string): ChangedFile[] {
  const byPath = new Map<string, { status: string; sources: Set<ChangeSource> }>();
  const add = (path: string, status: string, source: ChangeSource): void => {
    const existing = byPath.get(path);
    if (existing) {
      existing.sources.add(source);
      if (existing.status === "?" || source === "committed") existing.status = status;
    } else {
      byPath.set(path, { status, sources: new Set([source]) });
    }
  };

  const diff = (extra: readonly string[]): { status: string; path: string }[] =>
    parseNameStatusZ(git(cwd, ["diff", "--no-ext-diff", "--name-status", "-z", "--no-renames", ...extra]));

  for (const { status, path } of diff([`${baseSha}...HEAD`])) add(path, status, "committed");
  for (const { status, path } of diff(["--cached"])) add(path, status, "staged");
  for (const { status, path } of diff([])) add(path, status, "unstaged");
  for (const path of parsePathsZ(git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]))) add(path, "?", "untracked");

  return [...byPath.entries()]
    .map(([path, value]) => ({ path, status: value.status, sources: [...value.sources] }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface ScopeViolation {
  readonly path: string;
  readonly reason: "forbidden" | "outside_allowed_files";
}

export interface ScopeResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly violations: readonly ScopeViolation[];
}

/**
 * Checks changed paths against a packet's blast radius. `allowed_files` is strict (exact case, no
 * wildcard dotfiles); `forbidden_touches` is deliberately broad (dotfiles and case-folded) so a
 * rule like `secrets/**` still catches `Secrets/.Key`. Paths in `exempt` are skipped.
 */
export function checkScope(
  paths: readonly string[],
  allowed: readonly string[],
  forbidden: readonly string[] = [],
  exempt: readonly string[] = []
): ScopeResult {
  const violations: ScopeViolation[] = [];
  let checked = 0;
  for (const path of paths) {
    if (matchesAny(path, exempt, { dot: true })) continue;
    checked++;
    if (matchesAny(path, forbidden, { dot: true, ignoreCase: true })) {
      violations.push({ path, reason: "forbidden" });
    } else if (!matchesAny(path, allowed)) {
      violations.push({ path, reason: "outside_allowed_files" });
    }
  }
  return { ok: violations.length === 0, checked, violations };
}

export type RiskClass = "low" | "medium" | "high";

export function riskOf(config: AgentFrameworkConfig, paths: readonly string[]): RiskClass {
  const options = { dot: true, ignoreCase: true } as const;
  if (paths.some((path) => matchesAny(path, config.risk_floors.high, options))) return "high";
  if (paths.some((path) => matchesAny(path, config.risk_floors.medium, options))) return "medium";
  return "low";
}

export interface ModeSignals {
  readonly file_count: number;
  readonly risk: RiskClass;
  /** The lightest mode these signals allow. `validate` may raise a packet's mode to this, never lower it. */
  readonly required_mode: ModeId;
}

/** Computes the minimum mode from real changes: >10 files or high risk -> a2a-complex; 3-10 files or medium -> dual-simple. */
export function computeModeSignals(config: AgentFrameworkConfig, paths: readonly string[]): ModeSignals {
  const risk = riskOf(config, paths);
  let required: ModeId = "solo";
  if (risk === "high" || paths.length > 10) required = "a2a-complex";
  else if (risk === "medium" || paths.length >= 3) required = "dual-simple";
  return { file_count: paths.length, risk, required_mode: required };
}

export const heavierMode = (a: ModeId, b: ModeId): ModeId => (modeRank(a) >= modeRank(b) ? a : b);
