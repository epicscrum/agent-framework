import { afterEach, describe, expect, it } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimTask, readReport } from "../src/claims";
import { defaultConfig, serializeConfig } from "../src/config";
import type { TaskPacket, ValidationReport } from "../src/schemas";
import { writeHandoff, writePacket, writeVerdict } from "../src/tasks";
import {
  ValidateError,
  canonicalJson,
  computeReportHash,
  validateTask,
  verifyReportForVerdict,
  verifyReportHash,
  type CommandRunner,
} from "../src/validate";
import { createGitFixture, type GitFixture } from "./helpers/git-fixture";

const config = defaultConfig("dual-agent-loop"); // builder claude-code; orchestrator/reviewer antigravity
const NOW = new Date("2026-12-23T01:00:00.000Z");
const BUILDER = "claude-code";
const REVIEWER = "antigravity";

let fixture: GitFixture | undefined;
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

const repo = (): GitFixture =>
  (fixture = createGitFixture({
    "README.md": "# fixture\n",
    "src/index.ts": "export {};\n",
    "agent-framework.config.json": serializeConfig(config),
  }));

const passing: CommandRunner = () => ({ status: 0, output: "" });
const recording = (log: string[]): CommandRunner => (command) => {
  log.push(command);
  return { status: 0, output: "" };
};

const makePacket = (f: GitFixture, over: Partial<TaskPacket> = {}): TaskPacket => ({
  schema_version: "2.0",
  task_id: "T1",
  mode: "solo",
  base_branch: "main",
  base_sha: f.baseSha,
  allowed_files: ["src/**"],
  forbidden_touches: [],
  acceptance_criteria: [{ id: "AC-1", description: "gate passes", check_id: "gate:default" }],
  ...over,
});

/** Commit the packet as the orchestrator would, then return it. */
const submit = (f: GitFixture, over: Partial<TaskPacket> = {}): TaskPacket => {
  const packet = makePacket(f, over);
  writePacket(f.dir, packet);
  f.commit("orchestrator: submit packet");
  return packet;
};

const claim = (f: GitFixture, packet: TaskPacket, actor = BUILDER): void => {
  claimTask({ cwd: f.dir, config, packet, actor, packetCommitted: true, now: NOW });
};

const run = (f: GitFixture, over: Partial<Parameters<typeof validateTask>[0]> = {}) =>
  validateTask({ cwd: f.dir, taskId: "T1", actor: BUILDER, runner: passing, now: NOW, ...over }).report;

const status = (report: ValidationReport, id: string) => report.checks.find((item) => item.id === id);

describe("validateTask: the happy path", () => {
  it("passes for a claimed builder with an in-scope, committed change", () => {
    const f = repo();
    const packet = submit(f);
    claim(f, packet);
    f.write("src/feature.ts");
    f.commit("work");

    const report = run(f);
    expect(report.ok).toBe(true);
    expect(report.produced_by).toEqual({ actor: BUILDER, role: "builder", environment: "local" });
    expect(report.head_sha).toBe(f.head());
    expect(verifyReportHash(report)).toBe(true);
    expect(status(report, "live_claim")?.status).toBe("passed");
    expect(status(report, "scope")?.status).toBe("passed");
    expect(readReport(f.dir, "T1", f.head())).toEqual(report);
  });

  it("runs the configured gate commands once each, never a bare codesentry", () => {
    const f = repo();
    claim(f, submit(f));
    f.write("src/feature.ts");
    f.commit("work");

    const commands: string[] = [];
    run(f, { runner: recording(commands) });
    expect(commands).toEqual(["npx @epicscrum/codesentry scan", "npx tsc --noEmit", "npx vitest run"]);
  });

  it("does not trust packet text as a command", () => {
    const f = repo();
    expect(() => submit(f, { acceptance_criteria: [{ id: "AC-1", description: "x", check_id: "rm -rf /" }] })).toThrow();
    // A well-formed id that the config does not define fails the run instead of executing anything.
    claim(f, submit(f, { acceptance_criteria: [{ id: "AC-1", description: "x", check_id: "unknown-check" }] }));
    const commands: string[] = [];
    const report = run(f, { runner: recording(commands) });
    expect(status(report, "unknown-check")?.status).toBe("failed");
    expect(commands).not.toContain("unknown-check");
  });
});

describe("validateTask: blast radius and mode", () => {
  it("fails a file outside allowed_files, including an untracked one", () => {
    const f = repo();
    claim(f, submit(f));
    f.write("docs/notes.md");
    const report = run(f);
    expect(report.ok).toBe(false);
    expect(status(report, "scope")?.details).toContain("docs/notes.md");
  });

  describe.each([
    ["committed on the branch", (f: GitFixture) => { f.write("docs/out.md"); f.commit("out of scope"); }],
    ["staged", (f: GitFixture) => { f.write("docs/out.md"); f.git("add", "docs/out.md"); }],
    ["untracked", (f: GitFixture) => { f.write("docs/out.md"); }],
    ["modified, unstaged", (f: GitFixture) => { f.write("README.md", "changed\n"); }],
    ["deleted", (f: GitFixture) => { rmSync(join(f.dir, "README.md")); }],
    ["renamed from out of scope into scope", (f: GitFixture) => { f.git("mv", "README.md", "src/readme.md"); }],
  ])("out-of-scope change: %s", (_name, change) => {
    it("fails the scope check", () => {
      const f = repo();
      claim(f, submit(f));
      change(f);
      const report = run(f);
      expect(report.ok).toBe(false);
      expect(status(report, "scope")?.status).toBe("failed");
    });
  });

  it("fails a forbidden touch even when allowed_files would permit it", () => {
    const f = repo();
    claim(f, submit(f, { forbidden_touches: ["src/secret/**"] }));
    f.write("src/secret/key.ts");
    expect(status(run(f), "scope")?.status).toBe("failed");
  });

  it("never lets a builder edit waivers.jsonl, whatever allowed_files says", () => {
    const f = repo();
    claim(f, submit(f, { allowed_files: ["src/**", ".agents/a2a/**"] }));
    f.write(".agents/a2a/waivers.jsonl", "{}\n");
    expect(status(run(f), "scope")?.status).toBe("failed");
  });

  it("raises the mode: three files cannot be a solo task", () => {
    const f = repo();
    claim(f, submit(f));
    for (const name of ["a", "b", "c"]) f.write(`src/${name}.ts`);
    f.commit("work");
    const mode = status(run(f), "mode");
    expect(mode?.status).toBe("failed");
    expect(mode?.details).toContain("dual-simple");
  });

  it("raises the mode for a high-risk path even when it is one file", () => {
    const f = repo();
    claim(f, submit(f, { allowed_files: ["package.json"] }));
    f.write("package.json", "{}\n");
    const mode = status(run(f), "mode");
    expect(mode?.status).toBe("failed");
    expect(mode?.details).toContain("a2a-complex");
  });

  it("does not count the task's own packet files toward the file count", () => {
    const f = repo();
    claim(f, submit(f));
    f.write("src/a.ts");
    f.write("src/b.ts");
    f.write(".agents/a2a/artifacts/T1/notes.md", "notes\n");
    expect(status(run(f), "mode")?.status).toBe("passed");
  });

  it("reports a malformed handoff as a failed check instead of crashing", () => {
    const f = repo();
    claim(f, submit(f));
    f.write(".agents/a2a/artifacts/T1/handoff.json", "{}\n");
    expect(status(run(f), "handoff")?.status).toBe("failed");
  });
});

describe("validateTask: packet immutability", () => {
  it("fails when allowed_files was widened after the packet was committed", () => {
    const f = repo();
    claim(f, submit(f));
    writePacket(f.dir, makePacket(f, { allowed_files: ["**"] }));
    f.write("docs/notes.md");
    const report = run(f);
    expect(status(report, "packet_immutable")?.status).toBe("failed");
    expect(report.ok).toBe(false);
  });

  it("fails when acceptance criteria were weakened or the mode lowered", () => {
    const f = repo();
    const packet = submit(f, { mode: "dual-simple" });
    claim(f, packet);
    writePacket(f.dir, { ...packet, mode: "solo" });
    expect(status(run(f), "packet_immutable")?.status).toBe("failed");
  });

  it("detects a packet rewritten in a later commit", () => {
    const f = repo();
    claim(f, submit(f));
    writePacket(f.dir, makePacket(f, { allowed_files: ["**"] }));
    f.commit("sneaky widening");
    expect(status(run(f), "packet_immutable")?.status).toBe("failed");
  });

  it("allows an uncommitted packet locally but not in CI", () => {
    const f = repo();
    const packet = makePacket(f);
    writePacket(f.dir, packet);
    claim(f, packet);
    expect(status(run(f), "packet_immutable")?.status).toBe("passed");
    expect(status(run(f, { ci: true }), "packet_immutable")?.status).toBe("failed");
  });

  it("fails a base_sha that is not an ancestor of HEAD", () => {
    const f = repo();
    claim(f, submit(f, { base_sha: "a".repeat(40) }));
    expect(status(run(f), "base_sha")?.status).toBe("failed");
  });
});

describe("validateTask: checks, waivers and failures", () => {
  const failing: CommandRunner = (command) =>
    command.includes("vitest") ? { status: 1, output: "FAIL tests/a.test.ts\nError: expected 1 to be 2" } : { status: 0, output: "" };

  it("fails a check that exits non-zero and records a failure signature", () => {
    const f = repo();
    claim(f, submit(f));
    const report = run(f, { runner: failing });
    const gate = status(report, "gate:default");
    expect(report.ok).toBe(false);
    expect(gate?.status).toBe("failed");
    expect(gate?.failure_signature).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not trust a builder's receipts: a failing re-run fails even with a passing receipt", () => {
    const f = repo();
    claim(f, submit(f));
    f.write("src/a.ts");
    const head = f.commit("work");
    writeHandoff(f.dir, {
      task_id: "T1",
      actor: BUILDER,
      head_sha: head,
      tree_sha: f.git("rev-parse", "HEAD^{tree}").trim(),
      summary: "all green",
      hint_receipts: [{ check: "gate:default", command: "npx vitest run", exit_code: 0, timestamp: NOW.toISOString() }],
    });
    expect(run(f, { runner: failing }).ok).toBe(false);
  });

  const waiver = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      waiver_id: "W-1",
      epic_id: "E1",
      task_id: "T1",
      gate_name: "gate:default",
      reason: "flaky upstream outage, tracked",
      approved_by: "human:owner",
      scope: "this task only",
      created_at: "2026-12-22T00:00:00.000Z",
      expires_at: "2026-12-30T00:00:00.000Z",
      ...over,
    }) + "\n";

  const withWaiver = (line: string): GitFixture => {
    const f = repo();
    f.write(".agents/a2a/waivers.jsonl", line);
    f.commit("owner: waiver");
    // base_sha stays at the original base, so the waiver commit is part of the branch diff; allow it.
    claim(f, submit(f, { allowed_files: ["src/**", ".agents/a2a/waivers.jsonl"] }));
    return f;
  };

  it("turns a failed check into waived when a valid human waiver covers it", () => {
    const f = withWaiver(waiver());
    const report = run(f, { runner: failing, role: "orchestrator", actor: REVIEWER });
    expect(status(report, "gate:default")?.status).toBe("waived");
    expect(report.waivers.map((w) => w.waiver_id)).toEqual(["W-1"]);
  });

  it("ignores an expired waiver", () => {
    const f = withWaiver(waiver({ expires_at: "2026-12-23T00:00:00.000Z" }));
    expect(status(run(f, { runner: failing, role: "orchestrator", actor: REVIEWER }), "gate:default")?.status).toBe("failed");
  });

  it("fails on an agent-approved waiver line and does not apply it", () => {
    const f = withWaiver(waiver({ approved_by: "claude-code" }));
    const report = run(f, { runner: failing, role: "orchestrator", actor: REVIEWER });
    expect(status(report, "waivers")?.status).toBe("failed");
    expect(status(report, "gate:default")?.status).toBe("failed");
  });

  it("does not apply a waiver for a different task", () => {
    const f = withWaiver(waiver({ task_id: "OTHER" }));
    expect(status(run(f, { runner: failing, role: "orchestrator", actor: REVIEWER }), "gate:default")?.status).toBe("failed");
  });
});

describe("validateTask: claims, handoffs, roles and CI", () => {
  it("requires a live claim for a builder, locally", () => {
    const f = repo();
    submit(f);
    const report = run(f);
    expect(status(report, "live_claim")?.status).toBe("failed");
    expect(report.ok).toBe(false);
  });

  it("fails an expired lease and tells the builder to claim again", () => {
    const f = repo();
    claim(f, submit(f));
    const later = new Date(NOW.getTime() + 2 * 60 * 60_000);
    const report = run(f, { now: later });
    expect(status(report, "live_claim")?.status).toBe("failed");
    expect(status(report, "live_claim")?.details).toContain("lease expired");
  });

  it("fails when another agent holds the claim", () => {
    const f = repo();
    const packet = submit(f);
    claim(f, packet, BUILDER);
    expect(status(run(f, { actor: "someone-else" }), "live_claim")?.status).toBe("failed");
  });

  it("skips the live claim in CI and reports it as not applicable", () => {
    const f = repo();
    submit(f);
    const report = run(f, { ci: true, actor: "" });
    expect(status(report, "live_claim")?.status).toBe("skipped_not_applicable_in_ci");
    expect(report.produced_by).toMatchObject({ role: "ci", environment: "ci" });
    expect(report.ok).toBe(true);
    expect(readReport(f.dir, "T1", f.head())).toBeNull(); // CI never writes the local store
  });

  it("requires a handoff in CI for a task above solo", () => {
    const f = repo();
    submit(f, { mode: "dual-simple" });
    expect(status(run(f, { ci: true }), "handoff")?.status).toBe("failed");
  });

  it("flags a handoff that predates a code change, but accepts one followed only by task files", () => {
    const f = repo();
    claim(f, submit(f));
    f.write("src/a.ts");
    const head = f.commit("work");
    writeHandoff(f.dir, { task_id: "T1", actor: BUILDER, head_sha: head, tree_sha: f.git("rev-parse", "HEAD^{tree}").trim(), summary: "done" });
    f.commit("task files only");
    expect(status(run(f), "handoff")?.status).toBe("passed");

    f.write("src/b.ts");
    f.commit("more code");
    expect(status(run(f), "handoff")?.status).toBe("failed");
  });

  it("refuses a role the actor does not hold", () => {
    const f = repo();
    submit(f);
    expect(() => run(f, { role: "reviewer", actor: BUILDER })).toThrow(/does not hold the reviewer role/);
    expect(() => run(f, { role: "reviewer", actor: "" })).toThrow(ValidateError);
  });

  it("lets the reviewer produce a reviewer report, and demands a clean tree", () => {
    const f = repo();
    submit(f);
    const clean = run(f, { role: "reviewer", actor: REVIEWER });
    expect(clean.produced_by.role).toBe("reviewer");
    expect(clean.ok).toBe(true);

    f.write("src/dirty.ts");
    const dirty = run(f, { role: "reviewer", actor: REVIEWER });
    expect(status(dirty, "worktree_clean")?.status).toBe("failed");
    expect(dirty.ok).toBe(false);
  });
});

describe("validateTask: finding the task", () => {
  it("explains what to do when there is no packet", () => {
    const f = repo();
    expect(() => validateTask({ cwd: f.dir, actor: BUILDER, runner: passing })).toThrow(/claim --quick/);
  });

  it("points a legacy DISPATCH.json at migrate", () => {
    const f = repo();
    f.write(".agents/DISPATCH.json", "{}\n");
    expect(() => validateTask({ cwd: f.dir, actor: BUILDER, runner: passing })).toThrow(/migrate/);
  });

  it("ignores packets whose task already has a final verdict", () => {
    const f = repo();
    writePacket(f.dir, makePacket(f, { task_id: "DONE" }));
    writeVerdict(f.dir, { task_id: "DONE", reviewer: REVIEWER, head_sha: f.baseSha, validation_report_hash: "0".repeat(64), decision: "COMPLETED", notes: "" });
    submit(f, { task_id: "T1" });
    expect(validateTask({ cwd: f.dir, actor: BUILDER, runner: passing, ci: true }).report.task_id).toBe("T1");
  });

  it("asks for --task when several packets exist", () => {
    const f = repo();
    writePacket(f.dir, makePacket(f, { task_id: "A" }));
    writePacket(f.dir, makePacket(f, { task_id: "B" }));
    expect(() => validateTask({ cwd: f.dir, actor: BUILDER, runner: passing })).toThrow(/--task/);
  });

  it("rejects a v1 config with a migrate hint", () => {
    const f = repo();
    writeFileSync(join(f.dir, "agent-framework.config.json"), JSON.stringify({ topology: "human-only" }), "utf8");
    expect(() => validateTask({ cwd: f.dir, taskId: "T1", actor: BUILDER, runner: passing })).toThrow(/migrate/);
  });
});

describe("report hashing and verdict proof", () => {
  const base = (over: Partial<ValidationReport> = {}): ValidationReport => {
    const body = {
      schema_version: "2.0" as const,
      task_id: "T1",
      head_sha: "b".repeat(40),
      produced_by: { actor: "ci", role: "ci" as const, environment: "ci" as const },
      ok: true,
      checks: [{ id: "gate:default", status: "passed" as const, details: "ok" }],
      waivers: [],
      ...over,
    };
    return { ...body, report_hash: computeReportHash(body) };
  };

  it("hashes canonically, independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"x":2,"y":1}]},"b":1}');
  });

  it("detects any edit to a report", () => {
    const report = base();
    expect(verifyReportHash(report)).toBe(true);
    expect(verifyReportHash({ ...report, ok: false })).toBe(false);
    expect(verifyReportHash({ ...report, checks: [] })).toBe(false);
  });

  const head = "b".repeat(40);
  it("accepts a passing ci, reviewer or orchestrator report for HEAD", () => {
    for (const role of ["ci", "reviewer", "orchestrator"] as const) {
      const report = base({ produced_by: { actor: "x", role, environment: "local" } });
      expect(verifyReportForVerdict(report, report.report_hash, head).ok).toBe(true);
    }
  });

  it("rejects a builder report, a missing report, a hash mismatch, a stale head, a failing report and an edited one", () => {
    const builder = base({ produced_by: { actor: "x", role: "builder", environment: "local" } });
    expect(verifyReportForVerdict(builder, builder.report_hash, head).reason).toMatch(/builder/);
    expect(verifyReportForVerdict(null, "0".repeat(64), head).ok).toBe(false);

    const good = base();
    expect(verifyReportForVerdict(good, "1".repeat(64), head).reason).toMatch(/cited hash/);
    expect(verifyReportForVerdict(good, good.report_hash, "c".repeat(40)).reason).toMatch(/different commit/);

    const failed = base({ ok: false });
    expect(verifyReportForVerdict(failed, failed.report_hash, head).reason).toMatch(/not passing/);

    expect(verifyReportForVerdict({ ...good, ok: false }, good.report_hash, head).reason).toMatch(/hash does not match/);
  });
});
