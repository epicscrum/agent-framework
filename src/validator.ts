import { checkScope } from "./scope.js";

/** Result shape shared by the docs MCP gate. The v1 binary-loop validator was replaced by `validateTask` in `validate.ts`. */
export interface GateCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly details: string;
}

export function checkAllowedFiles(
  changedFiles: readonly string[],
  allowedGlobs: readonly string[],
  forbiddenGlobs: readonly string[] = []
): GateCheckResult {
  const scope = checkScope(changedFiles, allowedGlobs, forbiddenGlobs);
  const violations = scope.violations.map(
    ({ path, reason }) => `${path.replace(/\\/g, "/")} (${reason === "forbidden" ? "forbidden" : "outside allowed_files"})`
  );

  return {
    name: "allowed_files",
    ok: violations.length === 0,
    details:
      violations.length === 0
        ? `${changedFiles.length} changed file(s) within blast radius`
        : `Blast-radius violation(s): ${violations.join(", ")}`,
  };
}
