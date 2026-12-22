import { describe, expect, it } from "vitest";
import {
  ConfigError,
  actorRoles,
  canRelease,
  defaultConfig,
  expandCheck,
  isRestrictedActor,
  parseConfig,
  requiredCheckIds,
  serializeConfig,
  validateChecks,
} from "../src/config";
import { TOPOLOGY_IDS, type AgentFrameworkConfig } from "../src/schemas";

const base = (): AgentFrameworkConfig => defaultConfig("dual-agent-loop");

const withChecks = (checks: AgentFrameworkConfig["checks"]): AgentFrameworkConfig => ({ ...base(), checks });

describe("parseConfig", () => {
  it("round-trips every preset", () => {
    for (const id of TOPOLOGY_IDS) {
      const config = defaultConfig(id);
      expect(parseConfig(serializeConfig(config))).toEqual(config);
    }
  });

  it("points a v1 file at migrate", () => {
    const v1 = JSON.stringify({ topology: "dual-agent-loop", roles: { architect: "a", builder: "b", verifier: "c", release: "d" } });
    expect(() => parseConfig(v1)).toThrow(/v1 file.*migrate/s);
  });

  it("reports invalid JSON and schema errors as ConfigError", () => {
    expect(() => parseConfig("{nope")).toThrow(ConfigError);
    expect(() => parseConfig(JSON.stringify({ ...base(), max_mode: "swarm" }))).toThrow(/max_mode/);
  });

  it("tolerates a UTF-8 BOM", () => {
    expect(parseConfig(`\uFEFF${serializeConfig(base())}`).topology).toBe("dual-agent-loop");
  });

  it("rejects a config whose check includes an unknown check", () => {
    const config = withChecks({ a: { includes: ["missing"], args_policy: "none", required_in_modes: [] } });
    expect(() => parseConfig(serializeConfig(config))).toThrow(/unknown check "missing"/);
  });

  it("rejects include cycles", () => {
    const config = withChecks({
      a: { includes: ["b"], args_policy: "none", required_in_modes: [] },
      b: { includes: ["a"], args_policy: "none", required_in_modes: [] },
    });
    expect(() => validateChecks(config)).toThrow(/cycle/);
  });

  it("rejects a composite with an args policy", () => {
    const config = withChecks({
      t: { command: "x", args_policy: "none", required_in_modes: [] },
      c: { includes: ["t"], args_policy: "target_file_in_allowed", required_in_modes: [] },
    });
    expect(() => validateChecks(config)).toThrow(/composite/);
  });
});

describe("expandCheck", () => {
  it("expands gate:default to the three scoped default commands in order", () => {
    expect(expandCheck(base(), "gate:default").map((c) => c.command)).toEqual([
      "npx @epicscrum/codesentry scan",
      "npx tsc --noEmit",
      "npx vitest run",
    ]);
  });

  it("throws for an unknown check id", () => {
    expect(() => expandCheck(base(), "nope")).toThrow(/unknown check_id "nope"/);
  });

  it("never treats a command string as a check id", () => {
    expect(() => expandCheck(base(), "rm -rf /")).toThrow(ConfigError);
  });

  const targeted = withChecks({
    unit: { command: "npx vitest run", args_policy: "target_file_in_allowed", required_in_modes: [] },
    plain: { command: "npx tsc --noEmit", args_policy: "none", required_in_modes: [] },
  });

  it("appends a target_file only when it is inside allowed_files", () => {
    const result = expandCheck(targeted, "unit", { target_file: "tests/a.test.ts", allowed_files: ["tests/**"] });
    expect(result).toEqual([{ id: "unit", command: "npx vitest run tests/a.test.ts" }]);
  });

  it("rejects a target_file outside allowed_files", () => {
    expect(() => expandCheck(targeted, "unit", { target_file: "src/a.ts", allowed_files: ["tests/**"] })).toThrow(/outside allowed_files/);
  });

  it("rejects shell syntax and option-looking target files", () => {
    for (const bad of ["a.ts; rm -rf /", "$(whoami).ts", "a b.ts", "-rf", "a&b.ts", "`x`.ts", "a|b"]) {
      expect(() => expandCheck(targeted, "unit", { target_file: bad, allowed_files: ["**"] }), bad).toThrow(ConfigError);
    }
  });

  it("requires a target_file when the check takes one", () => {
    expect(() => expandCheck(targeted, "unit", { allowed_files: ["tests/**"] })).toThrow(/needs a target_file/);
  });

  it("rejects a target_file for a check that takes none", () => {
    expect(() => expandCheck(targeted, "plain", { target_file: "a.ts", allowed_files: ["**"] })).toThrow(/does not accept a target_file/);
  });
});

describe("requiredCheckIds", () => {
  it("returns checks marked required for the mode", () => {
    expect(requiredCheckIds(base(), "solo")).toEqual(["gate:default"]);
    const config = withChecks({
      a: { command: "x", args_policy: "none", required_in_modes: ["a2a-complex"] },
      b: { command: "y", args_policy: "none", required_in_modes: [] },
    });
    expect(requiredCheckIds(config, "a2a-complex")).toEqual(["a"]);
    expect(requiredCheckIds(config, "solo")).toEqual([]);
  });
});

describe("actor roles", () => {
  const config = base(); // orchestrator antigravity, builder claude-code, reviewer antigravity, releaser human

  it("maps agents to the roles the config gives them", () => {
    expect(actorRoles(config, "claude-code")).toEqual(["builder"]);
    expect(actorRoles(config, "antigravity")).toEqual(["orchestrator", "reviewer"]);
    expect(actorRoles(config, "stranger")).toEqual([]);
  });

  it("treats any human:<id> as a human holding the human role", () => {
    expect(actorRoles(config, "human:owner")).toEqual(["human"]);
    expect(actorRoles(config, "human")).toEqual(["human"]);
  });

  it("lets a human:<id> fill a role configured as human", () => {
    const humanBuilder = { ...config, roles: { ...config.roles, builder: "human" } };
    expect(actorRoles(humanBuilder, "human:owner")).toEqual(["builder", "human"]);
  });

  it("gives a single agent every role it is configured for (single-agent fallback)", () => {
    const solo = { ...config, roles: { orchestrator: "agent", builder: "agent", reviewer: "agent", releaser: "human" } };
    expect(actorRoles(solo, "agent")).toEqual(["orchestrator", "builder", "reviewer"]);
  });

  it("limits release authority to the releaser and humans", () => {
    expect(canRelease(config, "human:owner")).toBe(true);
    expect(canRelease(config, "claude-code")).toBe(false);
    expect(canRelease(config, "antigravity")).toBe(false);
    const agentReleaser = { ...config, roles: { ...config.roles, releaser: "antigravity" } };
    expect(canRelease(agentReleaser, "antigravity")).toBe(true);
  });

  it("treats an unidentified actor as restricted (fail closed)", () => {
    expect(isRestrictedActor(config, undefined)).toBe(true);
    expect(isRestrictedActor(config, "")).toBe(true);
    expect(isRestrictedActor(config, "claude-code")).toBe(true);
    expect(isRestrictedActor(config, "stranger")).toBe(true);
    expect(isRestrictedActor(config, "antigravity")).toBe(false);
    expect(isRestrictedActor(config, "human:owner")).toBe(false);
  });
});
