import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readClaim, listMessages } from "../src/claims";
import {
  CommandError,
  addWaiver,
  claimExisting,
  createHandoff,
  initProject,
  listWaivers,
  quickClaim,
  readinessAccept,
  readinessAnswer,
  readinessAsk,
  recordVerdict,
  syncProject,
} from "../src/commands";
import { CONFIG_FILE, ConfigError, defaultConfig, loadConfig, serializeConfig } from "../src/config";
import { dispatchToPacket, migrateConfigV1, migrateRepo } from "../src/migrate";
import { ClaimError } from "../src/claims";
import type { TaskPacket } from "../src/schemas";
import { readHandoff, readPacket, readVerdict, writePacket } from "../src/tasks";
import { validateTask, type CommandRunner } from "../src/validate";
import { VERSION } from "../src/version";
import { createGitFixture, type GitFixture } from "./helpers/git-fixture";

const config = defaultConfig("dual-agent-loop"); // orchestrator/reviewer antigravity, builder claude-code
const BUILDER = "claude-code";
const REVIEWER = "antigravity";
const OWNER = "human:owner";
const passing: CommandRunner = () => ({ status: 0, output: "" });

let fixture: GitFixture | undefined;
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

/** A repo on a feature branch with the v2 config committed. */
const repo = (): GitFixture => {
  const f = (fixture = createGitFixture({
    "README.md": "# fixture\n",
    "src/index.ts": "export {};\n",
    [CONFIG_FILE]: serializeConfig(config),
  }));
  f.git("switch", "-q", "-c", "feature/x");
  return f;
};

const packetFor = (f: GitFixture, over: Partial<TaskPacket> = {}): TaskPacket => ({
  schema_version: "2.0",
  task_id: "T1",
  mode: "dual-simple",
  base_branch: "main",
  base_sha: f.baseSha,
  allowed_files: ["src/**"],
  forbidden_touches: [],
  acceptance_criteria: [{ id: "AC-1", description: "gate", check_id: "gate:default" }],
  ...over,
});

const submit = (f: GitFixture, over: Partial<TaskPacket> = {}): TaskPacket => {
  const packet = packetFor(f, over);
  writePacket(f.dir, packet);
  f.commit("orchestrator: packet");
  return packet;
};

describe("claim --quick", () => {
  it("opens and claims a solo task for one low-risk file", () => {
    const f = repo();
    const result = quickClaim({ cwd: f.dir, files: ["src/index.ts"], actor: BUILDER });
    expect(result.packet).toMatchObject({ mode: "solo", allowed_files: ["src/index.ts"], base_sha: f.head() });
    expect(result.packet.task_id).toMatch(/^quick-[0-9a-f]{8}$/);
    expect(readPacket(f.dir, result.packet.task_id)).toEqual(result.packet);
    expect(readClaim(f.dir, result.packet.task_id)).toMatchObject({ state: "WORKING", claimed_by: BUILDER });
  });

  it("refuses to run on a protected branch", () => {
    const f = repo();
    f.git("switch", "-q", "main");
    expect(() => quickClaim({ cwd: f.dir, files: ["src/index.ts"], actor: BUILDER })).toThrow(/protected branch/);
  });

  it("refuses three files, a high-risk file and a medium-risk file", () => {
    const f = repo();
    expect(() => quickClaim({ cwd: f.dir, files: ["src/a.ts", "src/b.ts", "src/c.ts"], actor: BUILDER })).toThrow(/not a quick task/);
    expect(() => quickClaim({ cwd: f.dir, files: ["package.json"], actor: BUILDER })).toThrow(/not a quick task/);
    expect(() => quickClaim({ cwd: f.dir, files: ["tsconfig.json"], actor: BUILDER })).toThrow(/not a quick task/);
  });

  it("counts changes already in the diff, so work cannot be split into quick claims", () => {
    const f = repo();
    f.write("src/one.ts");
    f.write("src/two.ts");
    expect(() => quickClaim({ cwd: f.dir, files: ["src/three.ts"], actor: BUILDER })).toThrow(/not a quick task/);
  });

  it("does not count its own earlier packet toward the limit", () => {
    const f = repo();
    quickClaim({ cwd: f.dir, files: ["src/a.ts"], actor: BUILDER });
    expect(quickClaim({ cwd: f.dir, files: ["src/b.ts"], actor: BUILDER }).claim.state).toBe("WORKING");
  });

  it("rejects patterns and traversal, and needs an identified builder", () => {
    const f = repo();
    expect(() => quickClaim({ cwd: f.dir, files: ["src/**"], actor: BUILDER })).toThrow(/plain relative path/);
    expect(() => quickClaim({ cwd: f.dir, files: ["../outside.ts"], actor: BUILDER })).toThrow(/plain relative path/);
    expect(() => quickClaim({ cwd: f.dir, files: [], actor: BUILDER })).toThrow(CommandError);
    expect(() => quickClaim({ cwd: f.dir, files: ["src/a.ts"], actor: "" })).toThrow(/AGENT_FRAMEWORK_ACTOR/);
    expect(() => quickClaim({ cwd: f.dir, files: ["src/a.ts"], actor: REVIEWER })).toThrow(ClaimError);
  });
});

describe("claim <taskId> and readiness", () => {
  it("claims a committed packet and renews on a second call", () => {
    const f = repo();
    submit(f);
    expect(claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER }).action).toBe("acquired");
    expect(claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER }).action).toBe("renewed");
  });

  it("will not claim a non-solo packet that is not committed, or an unknown task", () => {
    const f = repo();
    writePacket(f.dir, packetFor(f));
    expect(() => claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER })).toThrow(/must commit its packet/);
    expect(() => claimExisting({ cwd: f.dir, taskId: "nope", actor: BUILDER })).toThrow(/No packet/);
  });

  it("blocks a claim while INPUT_REQUIRED until the orchestrator answers", () => {
    const f = repo();
    submit(f);
    readinessAsk({ cwd: f.dir, taskId: "T1", actor: BUILDER, question: "Which API version?" });
    expect(readClaim(f.dir, "T1")).toMatchObject({ state: "INPUT_REQUIRED", claimed_by: null });
    expect(() => claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER })).toThrow(ClaimError);
    expect(() => readinessAnswer({ cwd: f.dir, taskId: "T1", actor: BUILDER, answer: "self-answer" })).toThrow(ClaimError);

    readinessAnswer({ cwd: f.dir, taskId: "T1", actor: REVIEWER, answer: "v2" });
    expect(claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER }).claim.state).toBe("WORKING");
    expect(listMessages(f.dir, "T1").map((m) => m.kind)).toEqual(["INPUT_REQUIRED", "ANSWER"]);
  });

  it("needs a concrete question, and records an accepted readiness check", () => {
    const f = repo();
    submit(f);
    expect(() => readinessAsk({ cwd: f.dir, taskId: "T1", actor: BUILDER, question: "  " })).toThrow(ClaimError);
    readinessAccept({ cwd: f.dir, taskId: "T1", actor: BUILDER });
    expect(listMessages(f.dir, "T1")[0]?.kind).toBe("READINESS_ACCEPTED");
    expect(() => readinessAccept({ cwd: f.dir, taskId: "T1", actor: REVIEWER })).toThrow(/builder role/);
  });
});

describe("handoff, verdict and the full lifecycle", () => {
  const work = (f: GitFixture): void => {
    submit(f);
    claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER });
    f.write("src/feature.ts");
    f.commit("work");
  };

  it("hands off only committed work, then moves to READY_FOR_AUDIT", () => {
    const f = repo();
    work(f);
    f.write("src/uncommitted.ts");
    expect(() => createHandoff({ cwd: f.dir, taskId: "T1", actor: BUILDER, summary: "done" })).toThrow(/uncommitted/);
    f.git("add", "-A");
    f.commit("more");

    const result = createHandoff({ cwd: f.dir, taskId: "T1", actor: BUILDER, summary: "done" });
    expect(result.claim.state).toBe("READY_FOR_AUDIT");
    expect(readHandoff(f.dir, "T1")).toMatchObject({ head_sha: f.head(), actor: BUILDER, summary: "done" });
  });

  it("refuses a handoff from an agent without the claim", () => {
    const f = repo();
    work(f);
    expect(() => createHandoff({ cwd: f.dir, taskId: "T1", actor: REVIEWER, summary: "x" })).toThrow(/WORKING claim/);
  });

  it("completes only with a reviewer report, never a builder's own", () => {
    const f = repo();
    work(f);
    createHandoff({ cwd: f.dir, taskId: "T1", actor: BUILDER, summary: "done" });
    f.commit("task files");

    // The builder's own report is stored, but it cannot back a verdict.
    validateTask({ cwd: f.dir, taskId: "T1", actor: BUILDER, runner: passing });
    expect(() => recordVerdict({ cwd: f.dir, taskId: "T1", actor: REVIEWER, decision: "COMPLETED", notes: "" })).toThrow(/builder report/);
    expect(readVerdict(f.dir, "T1")).toBeNull();
    expect(readClaim(f.dir, "T1")?.state).toBe("READY_FOR_AUDIT");

    validateTask({ cwd: f.dir, taskId: "T1", actor: REVIEWER, role: "reviewer", runner: passing });
    const result = recordVerdict({ cwd: f.dir, taskId: "T1", actor: REVIEWER, decision: "COMPLETED", notes: "ok" });
    expect(result.transitioned).toBe(true);
    expect(readClaim(f.dir, "T1")?.state).toBe("COMPLETED");
    expect(readVerdict(f.dir, "T1")).toMatchObject({ decision: "COMPLETED", reviewer: REVIEWER, head_sha: f.head() });
  });

  it("refuses a self-review and a verdict from an actor with no reviewing role", () => {
    const f = repo();
    work(f);
    createHandoff({ cwd: f.dir, taskId: "T1", actor: BUILDER, summary: "done" });
    expect(() => recordVerdict({ cwd: f.dir, taskId: "T1", actor: BUILDER, decision: "REVISE_REQUESTED", notes: "x" })).toThrow(/reviewing role|review its own/);
    expect(() => recordVerdict({ cwd: f.dir, taskId: "T1", actor: "stranger", decision: "COMPLETED", notes: "" })).toThrow(/reviewing role/);
    expect(() => recordVerdict({ cwd: f.dir, taskId: "T1", actor: REVIEWER, decision: "MAYBE", notes: "" })).toThrow(/Unknown decision/);
  });

  it("requests a revision, which lets the builder claim again", () => {
    const f = repo();
    work(f);
    createHandoff({ cwd: f.dir, taskId: "T1", actor: BUILDER, summary: "done" });
    recordVerdict({ cwd: f.dir, taskId: "T1", actor: REVIEWER, decision: "REVISE_REQUESTED", notes: "add tests" });
    expect(readClaim(f.dir, "T1")).toMatchObject({ state: "REVISE_REQUESTED", retry_count: 1 });
    expect(claimExisting({ cwd: f.dir, taskId: "T1", actor: BUILDER }).claim.state).toBe("WORKING");
  });

  it("does not leave a verdict behind when the claim cannot move", () => {
    const f = repo();
    work(f); // still WORKING, not READY_FOR_AUDIT
    expect(() => recordVerdict({ cwd: f.dir, taskId: "T1", actor: REVIEWER, decision: "REVISE_REQUESTED", notes: "x" })).toThrow(/Cannot record/);
    expect(readVerdict(f.dir, "T1")).toBeNull();
  });
});

describe("waiver add", () => {
  const add = (f: GitFixture, over: Partial<Parameters<typeof addWaiver>[0]> = {}) =>
    addWaiver({ cwd: f.dir, actor: OWNER, epicId: "E1", gate: "gate:default", reason: "upstream outage, tracked in an issue", scope: "T1", days: 7, ...over });

  it("records a human waiver that the loader accepts", () => {
    const f = repo();
    const waiver = add(f);
    expect(waiver.approved_by).toBe(OWNER);
    expect(listWaivers(f.dir).valid.map((w) => w.waiver_id)).toEqual([waiver.waiver_id]);
    expect(listWaivers(f.dir).invalid).toEqual([]);
  });

  it("refuses an agent, an anonymous human, and an unbounded or over-long expiry", () => {
    const f = repo();
    expect(() => add(f, { actor: BUILDER })).toThrow(/human decision/);
    expect(() => add(f, { actor: "human" })).toThrow(/human:<your-id>/);
    expect(() => add(f, { days: 31 })).toThrow(/within 30 days/);
    expect(() => add(f, { days: 0 })).toThrow(/within 30 days/);
    expect(() => add(f, { reason: "short" })).toThrow();
  });
});

describe("init, switch and sync", () => {
  it("writes a v2 config, the workflow doc and the AGENTS block", () => {
    const f = repo();
    f.git("rm", "-q", "-f", CONFIG_FILE);
    initProject({ cwd: f.dir, topology: "human-single-ai" });
    expect(loadConfig(f.dir)).toMatchObject({ schema_version: "2.0", topology: "human-single-ai" });
    expect(readFileSync(join(f.dir, ".agents/managed/agent-framework/workflow.md"), "utf8")).toContain("human-single-ai");
    expect(readFileSync(join(f.dir, "AGENTS.md"), "utf8")).toContain(`BEGIN @epicscrum/agent-framework v${VERSION}`);
  });

  it("switch changes topology but keeps customised checks, risk floors and branches", () => {
    const f = repo();
    const custom = { ...config, protected_branches: ["main"], risk_floors: { high: ["secrets/**"], medium: [] } };
    writeFileSync(join(f.dir, CONFIG_FILE), serializeConfig(custom), "utf8");
    initProject({ cwd: f.dir, topology: "human-only" });
    expect(loadConfig(f.dir)).toMatchObject({ topology: "human-only", protected_branches: ["main"], risk_floors: { high: ["secrets/**"] } });
  });

  it("installs enforcement with --hooks, keeps it through sync, and removes it with --no-hooks", () => {
    const f = repo();
    initProject({ cwd: f.dir, topology: "dual-agent-loop", hooks: true });
    expect(loadConfig(f.dir).enforcement).toMatchObject({ claude_hook: true, git_hooks: true });
    expect(existsSync(join(f.dir, ".claude/hooks/claim-guard.mjs"))).toBe(true);
    expect(f.git("config", "--local", "core.hooksPath").trim()).toBe(".githooks");

    syncProject({ cwd: f.dir });
    expect(existsSync(join(f.dir, ".githooks/pre-push"))).toBe(true);

    initProject({ cwd: f.dir, topology: "dual-agent-loop", hooks: false });
    expect(existsSync(join(f.dir, ".claude/hooks/claim-guard.mjs"))).toBe(false);
    expect(existsSync(join(f.dir, ".githooks/pre-push"))).toBe(false);
  });

  it("does not install hooks unless asked", () => {
    const f = repo();
    initProject({ cwd: f.dir, topology: "dual-agent-loop" });
    expect(existsSync(join(f.dir, ".claude/settings.json"))).toBe(false);
    expect(loadConfig(f.dir).enforcement).toBeUndefined();
  });

  it("rejects a v1 config with a pointer to migrate, and sync without a config", () => {
    const f = repo();
    writeFileSync(join(f.dir, CONFIG_FILE), JSON.stringify({ topology: "human-only" }), "utf8");
    expect(() => initProject({ cwd: f.dir, topology: "human-only" })).toThrow(/migrate/);
    f.git("rm", "-q", "-f", CONFIG_FILE);
    expect(() => syncProject({ cwd: f.dir })).toThrow(/init/);
  });

  it("reports bad --harnesses values instead of writing anything", () => {
    const f = repo();
    expect(() => initProject({ cwd: f.dir, topology: "dual-agent-loop", harnesses: "nonsense" })).toThrow(/Invalid --harnesses/);
  });
});

describe("migrate", () => {
  const v1 = {
    topology: "dual-agent-loop",
    roles: { architect: "antigravity", builder: "claude-code", verifier: "antigravity", release: "human" },
    concurrency: { mode: "isolated-worktree", max_parallel_builders: 1, claim_lock_ttl_minutes: 60 },
    human_gate: "pre-merge",
    docs: { providers: [], harnesses: ["claude-code"], autoDetect: true },
  };

  it("renames v1 roles, adds the default checks and keeps docs", () => {
    const { config: migrated, notes } = migrateConfigV1(JSON.stringify(v1));
    expect(migrated).toMatchObject({
      schema_version: "2.0",
      topology: "dual-agent-loop",
      roles: { orchestrator: "antigravity", builder: "claude-code", reviewer: "antigravity", releaser: "human" },
      docs: { harnesses: ["claude-code"] },
    });
    expect(Object.keys(migrated.checks)).toContain("gate:default");
    expect(notes.join(" ")).toMatch(/concurrency/);
    expect(notes.join(" ")).toMatch(/human_gate/);
  });

  it("refuses a v2 file and garbage", () => {
    expect(() => migrateConfigV1(serializeConfig(config))).toThrow(/already a v2/);
    expect(() => migrateConfigV1("{")).toThrow(ConfigError);
    expect(() => migrateConfigV1(JSON.stringify({ topology: "nope" }))).toThrow(/topology/);
  });

  it("upgrades a v1 repo in place: config plus a legacy DISPATCH.json into a packet", () => {
    const f = repo();
    writeFileSync(join(f.dir, CONFIG_FILE), JSON.stringify(v1), "utf8");
    f.write(
      ".agents/DISPATCH.json",
      JSON.stringify({ epic_id: "EPIC-9", subtask_id: "S-1", status: "IN_PROGRESS", base_sha: f.baseSha.slice(0, 9), allowed_files: ["src/**"], forbidden_touches: ["dist/**"] })
    );

    const report = migrateRepo({ cwd: f.dir });
    expect(report.configMigrated).toBe(true);
    expect(report.packetWritten).toBe(".agents/a2a/tasks/S-1.json");
    expect(loadConfig(f.dir).schema_version).toBe("2.0");
    expect(readPacket(f.dir, "S-1")).toMatchObject({ epic_id: "EPIC-9", base_sha: f.baseSha, mode: "dual-simple", forbidden_touches: ["dist/**"] });
    expect(existsSync(join(f.dir, ".agents/DISPATCH.json"))).toBe(true);

    // Second run is a no-op for the config and leaves the packet alone.
    const again = migrateRepo({ cwd: f.dir });
    expect(again.configMigrated).toBe(false);
    expect(again.packetWritten).toBeNull();
    expect(again.notes.join(" ")).toMatch(/already exists/);
  });

  it("cannot resolve a base_sha that is not a commit", () => {
    const f = repo();
    expect(() =>
      dispatchToPacket(f.dir, { epic_id: "E", status: "QUEUED", base_sha: "deadbee", allowed_files: ["src/**"], forbidden_touches: [] })
    ).toThrow(/cannot resolve base_sha/);
  });

  it("says so when there is nothing to migrate", () => {
    const f = repo();
    expect(migrateRepo({ cwd: f.dir }).notes).toEqual(["Nothing to migrate."]);
  });
});

describe("version", () => {
  it("matches package.json (run `node scripts/gen-version.mjs` if this fails)", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});
