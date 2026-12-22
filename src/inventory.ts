import { spawnSync } from "node:child_process";
import type { AgentFrameworkConfig } from "./schemas.js";

export interface InventoryProbe {
  /** The check id that owns this command. */
  readonly check: string;
  /** The configured command, for the report. */
  readonly command: string;
  /** What to run to prove the tool resolves: the same launcher and package, plus `--version`. */
  readonly probe: string;
}

/**
 * For each atom check, the cheapest command that proves its binary resolves. `npx @scope/pkg scan`
 * becomes `npx @scope/pkg --version`, so nothing in the repo is scanned or tested.
 * Composite checks have no command of their own and are skipped.
 */
export function inventoryProbes(config: AgentFrameworkConfig): InventoryProbe[] {
  const probes: InventoryProbe[] = [];
  for (const [id, check] of Object.entries(config.checks)) {
    if (check.command === undefined) continue;
    const words = check.command.trim().split(/\s+/);
    const launcher = words[0] ?? "";
    // `npx <pkg>`, `pnpm exec <pkg>` style launchers keep their first two words; a bare binary keeps one.
    const keep = launcher === "npx" || launcher === "pnpx" || launcher === "bunx" ? 2 : launcher === "pnpm" || launcher === "yarn" || launcher === "npm" ? 3 : 1;
    probes.push({ check: id, command: check.command, probe: `${words.slice(0, keep).join(" ")} --version` });
  }
  return probes;
}

export interface InventoryResult extends InventoryProbe {
  readonly ok: boolean;
  readonly output: string;
}

/** Runs each probe. The probes come from the repo's own config, which is the same trust level as running its checks. */
export function runInventory(config: AgentFrameworkConfig, cwd: string = process.cwd()): InventoryResult[] {
  const seen = new Map<string, { ok: boolean; output: string }>();
  return inventoryProbes(config).map((probe) => {
    let outcome = seen.get(probe.probe);
    if (outcome === undefined) {
      const result = spawnSync(probe.probe, { cwd, shell: true, encoding: "utf8", timeout: 120_000 });
      outcome = { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "" };
      seen.set(probe.probe, outcome);
    }
    return { ...probe, ...outcome };
  });
}
