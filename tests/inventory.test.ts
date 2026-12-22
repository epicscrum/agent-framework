import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config";
import { inventoryProbes, runInventory } from "../src/inventory";
import type { AgentFrameworkConfig } from "../src/schemas";

describe("command inventory", () => {
  it("derives a --version probe per default atom check and skips composites", () => {
    const probes = inventoryProbes(defaultConfig("dual-agent-loop"));
    expect(probes.map((p) => [p.check, p.probe])).toEqual([
      ["codesentry", "npx @epicscrum/codesentry --version"],
      ["typecheck", "npx tsc --version"],
      ["test", "npx vitest --version"],
    ]);
  });

  it("keeps the package for npm-style launchers and the binary for bare commands", () => {
    const config = {
      ...defaultConfig("human-only"),
      checks: {
        a: { command: "pnpm exec eslint .", args_policy: "none", required_in_modes: [] },
        b: { command: "node scripts/check.mjs", args_policy: "none", required_in_modes: [] },
      },
    } as AgentFrameworkConfig;
    expect(inventoryProbes(config).map((p) => p.probe)).toEqual(["pnpm exec eslint --version", "node --version"]);
  });

  it("reports a command that does not resolve, and runs a shared probe once", () => {
    const config = {
      ...defaultConfig("human-only"),
      checks: {
        ok: { command: "node scripts/a.mjs", args_policy: "none", required_in_modes: [] },
        ok2: { command: "node scripts/b.mjs", args_policy: "none", required_in_modes: [] },
        missing: { command: "definitely-not-a-real-binary-xyz run", args_policy: "none", required_in_modes: [] },
      },
    } as AgentFrameworkConfig;
    const results = runInventory(config);
    expect(results.map((r) => [r.check, r.ok])).toEqual([["ok", true], ["ok2", true], ["missing", false]]);
  });
});
