import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkDocsMcp } from "./docs/check.js";
import { DispatchSchema, type DispatchState } from "./schemas.js";

export interface GateCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly details: string;
}

export interface BinaryLoopReport {
  readonly ok: boolean;
  readonly loop: 1 | 2;
  readonly checks: readonly GateCheckResult[];
}

function globToRegex(glob: string): RegExp {
  const normalised = glob.replace(/\\/g, "/");
  const escaped = normalised
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "::DOUBLE_STAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DOUBLE_STAR::/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function checkAllowedFiles(
  changedFiles: readonly string[],
  allowedGlobs: readonly string[],
  forbiddenGlobs: readonly string[] = []
): GateCheckResult {
  const allowedRegexes = allowedGlobs.map(globToRegex);
  const forbiddenRegexes = forbiddenGlobs.map(globToRegex);

  const violations: string[] = [];
  for (const file of changedFiles) {
    const norm = file.replace(/\\/g, "/");
    if (forbiddenRegexes.some((rx) => rx.test(norm))) {
      violations.push(`${norm} (forbidden)`);
      continue;
    }
    if (!allowedRegexes.some((rx) => rx.test(norm))) {
      violations.push(`${norm} (outside allowed_files)`);
    }
  }

  return {
    name: "allowed_files",
    ok: violations.length === 0,
    details:
      violations.length === 0
        ? `${changedFiles.length} changed file(s) within blast radius`
        : `Blast-radius violation(s): ${violations.join(", ")}`,
  };
}

function runShellGate(name: string, command: string, cwd: string): GateCheckResult {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
  });
  return {
    name,
    ok: result.status === 0,
    details: result.status === 0 ? "exit 0" : (result.stderr || result.stdout || `exit ${result.status}`).trim(),
  };
}

export function validateBinaryLoop(options: {
  readonly cwd?: string;
  readonly dispatchPath?: string;
  readonly loop?: 1 | 2;
  readonly changedFiles?: readonly string[];
  readonly skipCommands?: boolean;
}): BinaryLoopReport {
  const cwd = options.cwd ?? process.cwd();
  const loop = options.loop ?? 1;
  const dispatchFile = resolve(cwd, options.dispatchPath ?? ".agents/DISPATCH.json");
  const checks: GateCheckResult[] = [];

  let dispatch: DispatchState | null = null;
  if (!existsSync(dispatchFile)) {
    checks.push({ name: "dispatch_schema", ok: false, details: `Missing ${dispatchFile}` });
  } else {
    try {
      const raw = JSON.parse(readFileSync(dispatchFile, "utf8"));
      dispatch = DispatchSchema.parse(raw);
      checks.push({ name: "dispatch_schema", ok: true, details: `${dispatch.epic_id} (${dispatch.status})` });
    } catch (err) {
      checks.push({
        name: "dispatch_schema",
        ok: false,
        details: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (dispatch) {
    let changed = options.changedFiles;
    if (!changed) {
      const diff = spawnSync("git", ["diff", "--name-only"], { cwd, encoding: "utf8" });
      changed = diff.status === 0
        ? diff.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : [];
    }
    checks.push(checkAllowedFiles(changed, dispatch.allowed_files, dispatch.forbidden_touches));
  }

  if (!options.skipCommands) {
    // Scoped package name on purpose: a bare `codesentry` can resolve to an unrelated package on PATH.
    checks.push(runShellGate("codesentry", "npx @epicscrum/codesentry scan", cwd));
    checks.push(runShellGate("typecheck", "npx tsc --noEmit", cwd));
    checks.push(runShellGate("vitest", "npx vitest run", cwd));
    if (loop === 2) {
      checks.push(runShellGate("playwright_loop2", "npx playwright test", cwd));
    }
  }

  // Only present for repos that opted in to live docs MCP provisioning (EPIC-AF-005).
  const docsCheck = checkDocsMcp(cwd);
  if (docsCheck) checks.push(docsCheck);

  return {
    ok: checks.every((c) => c.ok),
    loop,
    checks,
  };
}
