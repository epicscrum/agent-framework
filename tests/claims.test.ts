import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaimError,
  claimPath,
  claimTask,
  commonDir,
  failureSignature,
  firstErrorLine,
  isLeaseExpired,
  listClaims,
  listMessages,
  readClaim,
  recordFailure,
  transitionClaim,
  writeMessage,
} from "../src/claims";
import { defaultConfig } from "../src/config";
import { createGitFixture, type GitFixture } from "./helpers/git-fixture";

const config = defaultConfig("dual-agent-loop"); // orchestrator+reviewer antigravity, builder claude-code
const T0 = new Date("2026-12-23T01:00:00.000Z");
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const soloPacket = { task_id: "T1", mode: "solo" } as const;
const complexPacket = { task_id: "T2", mode: "a2a-complex" } as const;

let fixture: GitFixture | undefined;
const extraDirs: string[] = [];
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = (): GitFixture => (fixture = createGitFixture());

const claim = (f: GitFixture, over: Partial<Parameters<typeof claimTask>[0]> = {}) =>
  claimTask({ cwd: f.dir, config, packet: soloPacket, actor: "claude-code", packetCommitted: false, now: T0, ...over });

describe("claimTask", () => {
  it("lets the builder claim a solo task without a committed packet", () => {
    const f = repo();
    const { claim: c, action } = claim(f);
    expect(action).toBe("acquired");
    expect(c).toMatchObject({ task_id: "T1", state: "WORKING", claimed_by: "claude-code", retry_count: 0, max_retries: 2 });
    expect(c.lease_expires_at).toBe(minutes(60).toISOString());
    expect(readClaim(f.dir, "T1")).toEqual(c);
  });

  it("refuses a non-builder and an unidentified actor", () => {
    const f = repo();
    expect(() => claim(f, { actor: "antigravity" })).toThrow(/builder role/);
    expect(() => claim(f, { actor: "" })).toThrow(ClaimError);
    expect(() => claim(f, { actor: "stranger" })).toThrow(/builder role/);
    expect(readClaim(f.dir, "T1")).toBeNull();
  });

  it("makes the builder wait for the orchestrator's committed packet on non-solo tasks", () => {
    const f = repo();
    expect(() => claim(f, { packet: complexPacket })).toThrow(/orchestrator must commit its packet/);
    expect(claim(f, { packet: complexPacket, packetCommitted: true }).action).toBe("acquired");
  });

  it("renews the lease when the same actor claims again", () => {
    const f = repo();
    claim(f);
    const again = claim(f, { now: minutes(30) });
    expect(again.action).toBe("renewed");
    expect(again.claim.renewed_count).toBe(1);
    expect(again.claim.lease_expires_at).toBe(minutes(90).toISOString());
  });

  it("refuses a second agent while the lease is live, and lets it take over once expired", () => {
    const f = repo();
    // Two humans can both fill a builder role configured as "human".
    const shared = { ...config, roles: { ...config.roles, builder: "human" } };
    const as = (actor: string, now: Date) =>
      claimTask({ cwd: f.dir, config: shared, packet: { task_id: "T9", mode: "solo" }, actor, packetCommitted: false, now });
    as("human:ann", T0);
    expect(() => as("human:bob", minutes(10))).toThrow(/held by human:ann/);
    const taken = as("human:bob", minutes(61));
    expect(taken.action).toBe("took_over_expired");
    expect(taken.claim.claimed_by).toBe("human:bob");
  });

  it("detects lease expiry", () => {
    const f = repo();
    const { claim: c } = claim(f);
    expect(isLeaseExpired(c, minutes(59))).toBe(false);
    expect(isLeaseExpired(c, minutes(60))).toBe(true);
    expect(isLeaseExpired({ ...c, lease_expires_at: null })).toBe(false);
  });

  it("refuses to claim a finished task", () => {
    const f = repo();
    claim(f);
    transitionClaim({ cwd: f.dir, config, taskId: "T1", to: "CANCELED", actor: "antigravity", context: { reason_recorded: true } });
    expect(() => claim(f)).toThrow(/already CANCELED/);
  });

  it("rejects task ids that could escape the claims directory", () => {
    const f = repo();
    for (const bad of ["../evil", "a/b", "..", ""]) {
      expect(() => claimPath(f.dir, bad), bad).toThrow(ClaimError);
    }
  });
});

describe("shared store", () => {
  it("keeps claims in the git common dir, never in the working tree", () => {
    const f = repo();
    claim(f);
    expect(claimPath(f.dir, "T1").startsWith(commonDir(f.dir))).toBe(true);
    expect(f.git("status", "--porcelain").trim()).toBe("");
  });

  it("is shared across worktrees of the same clone", () => {
    const f = repo();
    const parent = mkdtempSync(join(tmpdir(), "af-wt-"));
    extraDirs.push(parent);
    const worktree = join(parent, "wt");
    f.git("worktree", "add", "-q", "-b", "other", worktree);

    claim(f);
    expect(readClaim(worktree, "T1")?.claimed_by).toBe("claude-code");
    expect(commonDir(worktree)).toBe(commonDir(f.dir));
    expect(listClaims(worktree).map((c) => c.task_id)).toEqual(["T1"]);
  });

  it("fails closed on a corrupt claim file", () => {
    const f = repo();
    claim(f);
    writeFileSync(claimPath(f.dir, "T1"), "{not json", "utf8");
    expect(() => readClaim(f.dir, "T1")).toThrow(/not valid JSON/);
    writeFileSync(claimPath(f.dir, "T1"), JSON.stringify({ task_id: "T1", state: "WORKING" }), "utf8");
    expect(() => readClaim(f.dir, "T1")).toThrow(/invalid/);
  });

  it("leaves no lock or temp files behind", () => {
    const f = repo();
    claim(f);
    claim(f, { now: minutes(1) });
    expect(readdirSync(join(commonDir(f.dir), "agent-claims"))).toEqual(["T1.json"]);
  });
});

describe("transitionClaim", () => {
  const setup = (): GitFixture => {
    const f = repo();
    claim(f);
    return f;
  };
  const move = (f: GitFixture, to: Parameters<typeof transitionClaim>[0]["to"], actor: string, context = {}) =>
    transitionClaim({ cwd: f.dir, config, taskId: "T1", to, actor, context, now: minutes(5) });

  it("walks the happy path with the right actors", () => {
    const f = setup();
    expect(move(f, "READY_FOR_AUDIT", "claude-code", { handoff_current: true }).state).toBe("READY_FOR_AUDIT");
    expect(move(f, "COMPLETED", "antigravity", { passing_report_or_waiver: true })).toMatchObject({ state: "COMPLETED", lease_expires_at: null });
  });

  it("refuses the builder completing its own work, and refuses without a handoff", () => {
    const f = setup();
    expect(() => move(f, "READY_FOR_AUDIT", "claude-code")).toThrow(/handoff/);
    move(f, "READY_FOR_AUDIT", "claude-code", { handoff_current: true });
    expect(() => move(f, "COMPLETED", "claude-code", { passing_report_or_waiver: true })).toThrow(/needs one of/);
    expect(() => move(f, "COMPLETED", "antigravity")).toThrow(/passing report/);
  });

  it("counts a revision and re-leases on return to WORKING", () => {
    const f = setup();
    move(f, "READY_FOR_AUDIT", "claude-code", { handoff_current: true });
    expect(move(f, "REVISE_REQUESTED", "antigravity").retry_count).toBe(1);
    const back = move(f, "WORKING", "claude-code");
    expect(back).toMatchObject({ state: "WORKING", claimed_by: "claude-code", renewed_count: 1 });
    expect(back.lease_expires_at).toBe(minutes(65).toISOString());
  });

  it("stops revising once the retry budget is spent", () => {
    const f = setup();
    for (let round = 0; round < 2; round++) {
      move(f, "READY_FOR_AUDIT", "claude-code", { handoff_current: true });
      move(f, "REVISE_REQUESTED", "antigravity");
      move(f, "WORKING", "claude-code");
    }
    move(f, "READY_FOR_AUDIT", "claude-code", { handoff_current: true });
    expect(() => move(f, "REVISE_REQUESTED", "antigravity")).toThrow(/retry budget/);
    expect(move(f, "FAILED", "antigravity").state).toBe("FAILED");
  });

  it("throws for a task with no claim and for an unknown actor", () => {
    const f = repo();
    expect(() => move(f, "CANCELED", "antigravity", { reason_recorded: true })).toThrow(/no live claim/);
    claim(f);
    expect(() => move(f, "CANCELED", "stranger", { reason_recorded: true })).toThrow(/needs one of/);
  });
});

describe("failure signatures (2-strike stop)", () => {
  it("extracts the first error-looking line", () => {
    expect(firstErrorLine("\u001b[31m> build\u001b[0m\n\nsrc/a.ts(3,1): error TS2304: Cannot find name 'x'.\nmore")).toBe(
      "src/a.ts(3,1): error TS2304: Cannot find name 'x'."
    );
    expect(firstErrorLine("hello\nworld")).toBe("hello");
    expect(firstErrorLine("")).toBe("");
  });

  it("gives the same signature to the same failure at a different line number, and different ones otherwise", () => {
    const a = failureSignature("typecheck", "src/a.ts(3,1): error TS2304: Cannot find name 'x'.");
    const b = failureSignature("typecheck", "src/a.ts(40,9):   error TS2304: Cannot  find name 'x'.");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(failureSignature("test", "src/a.ts(3,1): error TS2304: Cannot find name 'x'.")).not.toBe(a);
    expect(failureSignature("typecheck", "error TS2322: Type 'a' is not assignable")).not.toBe(a);
  });

  const fail = (f: GitFixture, checkId: string, output: string) =>
    recordFailure({ cwd: f.dir, config, taskId: "T1", actor: "claude-code", checkId, output });

  it("moves to FAILED when the same failure happens twice", () => {
    const f = repo();
    claim(f);
    expect(fail(f, "typecheck", "error TS2304 at line 3").stopped).toBe(false);
    const second = fail(f, "typecheck", "error TS2304 at line 9");
    expect(second.stopped).toBe(true);
    expect(second.claim.state).toBe("FAILED");
    expect(readClaim(f.dir, "T1")?.state).toBe("FAILED");
  });

  it("keeps going when failures differ", () => {
    const f = repo();
    claim(f);
    expect(fail(f, "typecheck", "error TS1").stopped).toBe(false);
    expect(fail(f, "test", "AssertionError: x").stopped).toBe(false);
    expect(fail(f, "typecheck", "error TS9 different words").stopped).toBe(false);
    expect(readClaim(f.dir, "T1")?.state).toBe("WORKING");
  });

  it("only records failures against a WORKING task", () => {
    const f = repo();
    expect(() => fail(f, "x", "e")).toThrow(/no live claim/);
    claim(f);
    transitionClaim({ cwd: f.dir, config, taskId: "T1", to: "CANCELED", actor: "antigravity", context: { reason_recorded: true } });
    expect(() => fail(f, "x", "e")).toThrow(/not WORKING/);
  });
});

describe("messages", () => {
  it("writes one file per message, in order, and never overwrites", () => {
    const f = repo();
    const a = writeMessage({ cwd: f.dir, taskId: "T1", actor: "claude-code", kind: "note", body: "one", now: minutes(1) });
    const b = writeMessage({ cwd: f.dir, taskId: "T1", actor: "antigravity", kind: "note", body: "two", now: minutes(2) });
    const c = writeMessage({ cwd: f.dir, taskId: "T1", actor: "antigravity", kind: "note", body: "three", now: minutes(2) });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(listMessages(f.dir, "T1").map((m) => m.body).sort()).toEqual(["one", "three", "two"]);
    expect(existsSync(a)).toBe(true);
    expect(listMessages(f.dir, "none")).toEqual([]);
  });

  it("sanitises the actor in the file name", () => {
    const f = repo();
    const path = writeMessage({ cwd: f.dir, taskId: "T1", actor: "../../x y", kind: "note", body: "b", now: T0 });
    expect(path.startsWith(join(commonDir(f.dir), "agent-messages", "T1"))).toBe(true);
    expect(listMessages(f.dir, "T1")[0].actor).toBe("../../x y");
  });
});
