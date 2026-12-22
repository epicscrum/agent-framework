import { describe, expect, it } from "vitest";
import {
  ACTOR_ROLES,
  AgentFrameworkConfigSchema,
  CheckDefSchema,
  DEFAULT_CHECKS,
  HandoffArtifactSchema,
  LiveClaimSchema,
  ReviewVerdictSchema,
  TASK_STATES,
  TOPOLOGY_IDS,
  TOPOLOGY_PRESETS,
  TRANSITION_TABLE,
  TaskPacketSchema,
  ValidationReportSchema,
  WaiverRecordSchema,
  checkTransition,
  isTerminal,
  type ActorRole,
  type TaskState,
} from "../src/index";

const SHA = "a".repeat(40);
const NOW = "2026-12-23T01:00:00.000Z";

const packet = (overrides: Record<string, unknown> = {}) => ({
  schema_version: "2.0",
  task_id: "AF-006-S1",
  mode: "dual-simple",
  base_branch: "main",
  base_sha: SHA,
  allowed_files: ["src/**"],
  acceptance_criteria: [{ id: "AC1", description: "gate passes", check_id: "gate:default" }],
  ...overrides,
});

describe("config schema v2", () => {
  it("accepts every topology preset", () => {
    for (const id of TOPOLOGY_IDS) {
      expect(AgentFrameworkConfigSchema.safeParse(TOPOLOGY_PRESETS[id]).success, id).toBe(true);
    }
  });

  it("uses the unified role vocabulary and rejects the v1 one", () => {
    const preset = TOPOLOGY_PRESETS["dual-agent-loop"];
    expect(Object.keys(preset.roles).sort()).toEqual(["builder", "orchestrator", "releaser", "reviewer"]);
    const v1 = { ...preset, roles: { architect: "a", builder: "b", verifier: "c", release: "d" } };
    expect(AgentFrameworkConfigSchema.safeParse(v1).success).toBe(false);
  });

  it("rejects a v1 config (no schema_version)", () => {
    const { schema_version: _ignored, ...v1ish } = TOPOLOGY_PRESETS["dual-agent-loop"];
    expect(AgentFrameworkConfigSchema.safeParse(v1ish).success).toBe(false);
  });

  it("defaults protected branches and supports a trunk-only repo", () => {
    const { protected_branches: _ignored, ...rest } = TOPOLOGY_PRESETS["human-only"];
    expect(AgentFrameworkConfigSchema.parse(rest).protected_branches).toEqual(["main", "develop", "staging"]);
    expect(AgentFrameworkConfigSchema.parse({ ...rest, protected_branches: ["main"] }).protected_branches).toEqual(["main"]);
  });

  it("requires a check to have exactly one of command or includes", () => {
    expect(CheckDefSchema.safeParse({}).success).toBe(false);
    expect(CheckDefSchema.safeParse({ command: "x", includes: ["y"] }).success).toBe(false);
    expect(CheckDefSchema.safeParse({ command: "npx tsc --noEmit" }).success).toBe(true);
    expect(CheckDefSchema.safeParse({ includes: ["a", "b"] }).success).toBe(true);
  });

  it("ships a scoped codesentry command and a gate:default composite", () => {
    expect(DEFAULT_CHECKS.codesentry.command).toBe("npx @epicscrum/codesentry scan");
    expect(DEFAULT_CHECKS["gate:default"].includes).toEqual(["codesentry", "typecheck", "test"]);
  });
});

describe("task packet schema", () => {
  it("accepts a minimal valid packet and defaults forbidden_touches", () => {
    const parsed = TaskPacketSchema.parse(packet());
    expect(parsed.forbidden_touches).toEqual([]);
  });

  it("rejects raw shell commands where a check id belongs (no RCE from packets)", () => {
    for (const command of ["rm -rf /", "npx tsc --noEmit", "curl x | sh", "a b", "$(whoami)", "gate;rm"]) {
      const result = TaskPacketSchema.safeParse(
        packet({ acceptance_criteria: [{ id: "AC1", description: "d", check_id: command }] })
      );
      expect(result.success, command).toBe(false);
    }
  });

  it("rejects unknown keys (a packet cannot smuggle a command field)", () => {
    expect(TaskPacketSchema.safeParse(packet({ command: "rm -rf /" })).success).toBe(false);
    expect(
      TaskPacketSchema.safeParse(
        packet({ acceptance_criteria: [{ id: "AC1", description: "d", check_id: "gate:default", command: "x" }] })
      ).success
    ).toBe(false);
  });

  it("requires full-length hex SHAs", () => {
    for (const bad of ["abc1234", "A".repeat(40), "g".repeat(40), "a".repeat(39), "a".repeat(41), ""]) {
      expect(TaskPacketSchema.safeParse(packet({ base_sha: bad })).success, bad).toBe(false);
    }
    expect(TaskPacketSchema.safeParse(packet({ base_sha: "b".repeat(64) })).success).toBe(true);
  });

  it("rejects task ids that could escape a directory", () => {
    for (const bad of ["../x", "a/b", "a\\b", ".hidden", "", "x".repeat(65), "a b"]) {
      expect(TaskPacketSchema.safeParse(packet({ task_id: bad })).success, bad).toBe(false);
    }
  });

  it("rejects absolute paths and parent segments in globs", () => {
    for (const bad of ["/etc/passwd", "C:\\x", "../x", "src/../../x", "\\\\server\\share"]) {
      expect(TaskPacketSchema.safeParse(packet({ allowed_files: [bad] })).success, bad).toBe(false);
      expect(TaskPacketSchema.safeParse(packet({ forbidden_touches: [bad] })).success, bad).toBe(false);
    }
  });

  it("requires at least one allowed file and one acceptance criterion", () => {
    expect(TaskPacketSchema.safeParse(packet({ allowed_files: [] })).success).toBe(false);
    expect(TaskPacketSchema.safeParse(packet({ acceptance_criteria: [] })).success).toBe(false);
  });

  it("does not offer swarm as a packet mode in 2.0", () => {
    expect(TaskPacketSchema.safeParse(packet({ mode: "swarm" })).success).toBe(false);
  });
});

describe("claim, handoff, report, verdict and waiver schemas", () => {
  it("parses a live claim", () => {
    const claim = {
      task_id: "T1",
      state: "WORKING",
      claimed_by: "claude-code",
      claimed_at: NOW,
      lease_expires_at: NOW,
      renewed_count: 0,
      retry_count: 0,
      max_retries: 2,
      failure_signatures: [],
    };
    expect(LiveClaimSchema.safeParse(claim).success).toBe(true);
    expect(LiveClaimSchema.safeParse({ ...claim, state: "PAUSED" }).success).toBe(false);
  });

  it("requires full SHAs in a handoff and treats receipts as optional hints", () => {
    const handoff = { task_id: "T1", actor: "claude-code", head_sha: SHA, tree_sha: SHA, summary: "done" };
    expect(HandoffArtifactSchema.safeParse(handoff).success).toBe(true);
    expect(HandoffArtifactSchema.safeParse({ ...handoff, head_sha: "abc1234" }).success).toBe(false);
  });

  it("accepts only human approvers on a waiver", () => {
    const waiver = {
      waiver_id: "W1",
      epic_id: "EPIC-1",
      gate_name: "test",
      reason: "flaky upstream outage",
      approved_by: "human:owner",
      scope: "task",
      created_at: NOW,
      expires_at: NOW,
    };
    expect(WaiverRecordSchema.safeParse(waiver).success).toBe(true);
    for (const bad of ["claude-code", "agent:claude", "human", "human:", "human:a b", "orchestrator"]) {
      expect(WaiverRecordSchema.safeParse({ ...waiver, approved_by: bad }).success, bad).toBe(false);
    }
    expect(WaiverRecordSchema.safeParse({ ...waiver, reason: "short" }).success).toBe(false);
  });

  it("requires produced_by on a report and a hash on a verdict", () => {
    const report = {
      schema_version: "2.0",
      task_id: "T1",
      head_sha: SHA,
      produced_by: { actor: "ci", role: "ci", environment: "ci" },
      ok: true,
      checks: [{ id: "typecheck", status: "passed", details: "exit 0" }],
      waivers: [],
      report_hash: "f".repeat(64),
    };
    expect(ValidationReportSchema.safeParse(report).success).toBe(true);
    const { produced_by: _ignored, ...without } = report;
    expect(ValidationReportSchema.safeParse(without).success).toBe(false);
    expect(
      ValidationReportSchema.safeParse({ ...report, checks: [{ id: "x", status: "maybe", details: "" }] }).success
    ).toBe(false);

    const verdict = {
      task_id: "T1",
      reviewer: "antigravity",
      head_sha: SHA,
      validation_report_hash: "f".repeat(64),
      decision: "COMPLETED",
      notes: "",
    };
    expect(ReviewVerdictSchema.safeParse(verdict).success).toBe(true);
    expect(ReviewVerdictSchema.safeParse({ ...verdict, validation_report_hash: "" }).success).toBe(false);
    expect(ReviewVerdictSchema.safeParse({ ...verdict, decision: "MERGED" }).success).toBe(false);
  });
});

describe("transition table", () => {
  const ALL_ACTORS: readonly ActorRole[] = ACTOR_ROLES;
  const FULL = {
    retry_count: 0,
    max_retries: 2,
    handoff_current: true,
    passing_report_or_waiver: true,
    reason_recorded: true,
  } as const;

  it("has exactly one rule per (from, to) pair", () => {
    const keys = TRANSITION_TABLE.map((rule) => `${rule.from}->${rule.to}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("never leaves a terminal state", () => {
    for (const rule of TRANSITION_TABLE) {
      if (rule.from !== null) expect(isTerminal(rule.from), `${rule.from}->${rule.to}`).toBe(false);
    }
  });

  it("allows every declared transition for each permitted actor and denies every other actor", () => {
    for (const rule of TRANSITION_TABLE) {
      for (const actor of ALL_ACTORS) {
        const decision = checkTransition(rule.from, rule.to, [actor], FULL);
        expect(decision.ok, `${rule.from}->${rule.to} as ${actor}`).toBe(rule.actors.includes(actor));
      }
    }
  });

  it("denies every undeclared state pair", () => {
    const declared = new Set(TRANSITION_TABLE.map((rule) => `${rule.from}->${rule.to}`));
    const states: (TaskState | null)[] = [null, ...TASK_STATES];
    for (const from of states) {
      for (const to of TASK_STATES) {
        if (declared.has(`${from}->${to}`)) continue;
        expect(checkTransition(from, to, ALL_ACTORS, FULL).ok, `${from}->${to}`).toBe(false);
      }
    }
  });

  it("lets the builder move only builder states, never complete its own work", () => {
    expect(checkTransition("WORKING", "READY_FOR_AUDIT", ["builder"], FULL).ok).toBe(true);
    expect(checkTransition("READY_FOR_AUDIT", "COMPLETED", ["builder"], FULL).ok).toBe(false);
    expect(checkTransition("READY_FOR_AUDIT", "REVISE_REQUESTED", ["builder"], FULL).ok).toBe(false);
  });

  it("requires a current handoff to reach READY_FOR_AUDIT", () => {
    expect(checkTransition("WORKING", "READY_FOR_AUDIT", ["builder"], { ...FULL, handoff_current: false }).ok).toBe(false);
  });

  it("requires a passing report or waiver to reach COMPLETED", () => {
    expect(
      checkTransition("READY_FOR_AUDIT", "COMPLETED", ["reviewer"], { ...FULL, passing_report_or_waiver: false }).ok
    ).toBe(false);
  });

  it("enforces the retry budget on REVISE_REQUESTED and allows FAILED once it is spent", () => {
    expect(checkTransition("READY_FOR_AUDIT", "REVISE_REQUESTED", ["reviewer"], { retry_count: 1, max_retries: 2 }).ok).toBe(true);
    expect(checkTransition("READY_FOR_AUDIT", "REVISE_REQUESTED", ["reviewer"], { retry_count: 2, max_retries: 2 }).ok).toBe(false);
    expect(checkTransition("READY_FOR_AUDIT", "FAILED", ["reviewer"], { retry_count: 2, max_retries: 2 }).ok).toBe(true);
    expect(checkTransition("READY_FOR_AUDIT", "FAILED", ["reviewer"], { retry_count: 0, max_retries: 2 }).ok).toBe(false);
    expect(
      checkTransition("READY_FOR_AUDIT", "FAILED", ["reviewer"], { retry_count: 0, max_retries: 2, reason_recorded: true }).ok
    ).toBe(true);
  });

  it("supports REJECTED from READY_FOR_AUDIT and requires a recorded reason", () => {
    expect(checkTransition("READY_FOR_AUDIT", "REJECTED", ["reviewer"], { reason_recorded: true }).ok).toBe(true);
    expect(checkTransition("READY_FOR_AUDIT", "REJECTED", ["reviewer"], {}).ok).toBe(false);
  });

  it("lets only orchestrator or human cancel, from any non-terminal state", () => {
    for (const from of TASK_STATES.filter((state) => !isTerminal(state))) {
      expect(checkTransition(from, "CANCELED", ["orchestrator"], FULL).ok, from).toBe(true);
      expect(checkTransition(from, "CANCELED", ["builder"], FULL).ok, from).toBe(false);
    }
  });

  it("supports a multi-role actor (single-agent fallback)", () => {
    expect(checkTransition("READY_FOR_AUDIT", "COMPLETED", ["builder", "reviewer"], FULL).ok).toBe(true);
  });
});
