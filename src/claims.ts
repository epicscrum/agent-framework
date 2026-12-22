import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { actorRoles } from "./config.js";
import { git } from "./scope.js";
import {
  LiveClaimSchema,
  TaskIdSchema,
  ValidationReportSchema,
  checkTransition,
  isTerminal,
  type AgentFrameworkConfig,
  type LiveClaim,
  type TaskPacket,
  type TaskState,
  type TransitionContext,
  type ValidationReport,
} from "./schemas.js";

/**
 * Live claims are cooperative, machine-local bookkeeping. They live under the git COMMON dir, so
 * every worktree of a clone sees the same files, and they are never committed. `claimed_by` is a
 * label, not an identity: it stops two cooperating agents colliding, not a hostile one. The
 * required CI check and server-side rulesets are what bind everyone else.
 */

export class ClaimError extends Error {
  override readonly name = "ClaimError";
}

export const DEFAULT_LEASE_MINUTES = 60;
export const DEFAULT_MAX_RETRIES = 2;

export function commonDir(cwd: string): string {
  return resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]).trim());
}

const storeDir = (cwd: string, name: string): string => join(commonDir(cwd), name);
export const claimsDir = (cwd: string): string => storeDir(cwd, "agent-claims");
export const reportsDir = (cwd: string): string => storeDir(cwd, "agent-reports");

function safeTaskId(taskId: string): string {
  const parsed = TaskIdSchema.safeParse(taskId);
  if (!parsed.success) throw new ClaimError(`invalid task id "${taskId}"`);
  return parsed.data;
}

export const claimPath = (cwd: string, taskId: string): string => join(claimsDir(cwd), `${safeTaskId(taskId)}.json`);
export const messagesDir = (cwd: string, taskId: string): string => join(storeDir(cwd, "agent-messages"), safeTaskId(taskId));

// --- small sync lock + atomic write -----------------------------------------------------------

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

function withLock<T>(target: string, action: () => T): T {
  const lock = `${target}.lock`;
  mkdirSync(join(target, ".."), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true }); // stale
      } catch {
        // The holder released it between our checks.
      }
      if (attempt >= 100) throw new ClaimError(`could not lock ${target}`);
      sleepSync(25);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

// --- claim store -------------------------------------------------------------------------------

export function readClaim(cwd: string, taskId: string): LiveClaim | null {
  const path = claimPath(cwd, taskId);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ClaimError(`claim file for ${taskId} is not valid JSON (${(error as Error).message})`);
  }
  const parsed = LiveClaimSchema.safeParse(raw);
  if (!parsed.success) throw new ClaimError(`claim file for ${taskId} is invalid (${parsed.error.issues[0]?.message ?? "unknown"})`);
  return parsed.data;
}

export function listClaims(cwd: string): LiveClaim[] {
  const dir = claimsDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readClaim(cwd, name.slice(0, -".json".length)))
    .filter((claim): claim is LiveClaim => claim !== null);
}

export const isLeaseExpired = (claim: LiveClaim, now: Date = new Date()): boolean =>
  claim.lease_expires_at !== null && new Date(claim.lease_expires_at).getTime() <= now.getTime();

const addMinutes = (date: Date, minutes: number): string => new Date(date.getTime() + minutes * 60_000).toISOString();

function writeClaim(cwd: string, claim: LiveClaim): void {
  mkdirSync(claimsDir(cwd), { recursive: true });
  writeAtomic(claimPath(cwd, claim.task_id), `${JSON.stringify(LiveClaimSchema.parse(claim), null, 2)}\n`);
}

export interface ClaimOptions {
  readonly cwd: string;
  readonly config: AgentFrameworkConfig;
  readonly packet: Pick<TaskPacket, "task_id" | "mode">;
  readonly actor: string;
  /** True when the packet is already committed (the orchestrator submitted it). A builder may only self-submit a solo packet. */
  readonly packetCommitted: boolean;
  readonly now?: Date;
  readonly leaseMinutes?: number;
  readonly maxRetries?: number;
}

export interface ClaimResult {
  readonly claim: LiveClaim;
  readonly action: "acquired" | "renewed" | "took_over_expired";
}

/**
 * Acquires, renews or takes over the lease for a task. Moves SUBMITTED (or REVISE_REQUESTED) to
 * WORKING. A builder may implicitly submit its own packet only in solo mode; any other mode needs
 * the orchestrator's committed packet first.
 */
export function claimTask(options: ClaimOptions): ClaimResult {
  const { cwd, config, packet, actor } = options;
  const now = options.now ?? new Date();
  const roles = actorRoles(config, actor);
  if (!roles.includes("builder")) {
    throw new ClaimError(`${actor || "(unidentified actor)"} does not hold the builder role in this repo, so it cannot claim ${packet.task_id}`);
  }

  return withLock(claimPath(cwd, packet.task_id), () => {
    const existing = readClaim(cwd, packet.task_id);
    const lease = addMinutes(now, options.leaseMinutes ?? DEFAULT_LEASE_MINUTES);

    if (existing === null) {
      const submit = checkTransition(null, "SUBMITTED", options.packetCommitted ? ["orchestrator"] : roles);
      if (!options.packetCommitted && packet.mode !== "solo") {
        throw new ClaimError(
          `${packet.task_id} is a ${packet.mode} task: the orchestrator must commit its packet before a builder can claim it`
        );
      }
      if (!submit.ok) throw new ClaimError(submit.reason);
      const claim: LiveClaim = {
        task_id: packet.task_id,
        state: "WORKING",
        claimed_by: actor,
        claimed_at: now.toISOString(),
        lease_expires_at: lease,
        renewed_count: 0,
        retry_count: 0,
        max_retries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
        failure_signatures: [],
      };
      writeClaim(cwd, claim);
      return { claim, action: "acquired" as const };
    }

    if (isTerminal(existing.state)) throw new ClaimError(`${packet.task_id} is already ${existing.state}`);

    if (existing.state === "WORKING") {
      if (existing.claimed_by === actor) {
        const claim = { ...existing, lease_expires_at: lease, renewed_count: existing.renewed_count + 1 };
        writeClaim(cwd, claim);
        return { claim, action: "renewed" as const };
      }
      if (!isLeaseExpired(existing, now)) {
        throw new ClaimError(`${packet.task_id} is held by ${existing.claimed_by} until ${existing.lease_expires_at}`);
      }
      const claim = { ...existing, claimed_by: actor, claimed_at: now.toISOString(), lease_expires_at: lease, renewed_count: 0 };
      writeClaim(cwd, claim);
      return { claim, action: "took_over_expired" as const };
    }

    const decision = checkTransition(existing.state, "WORKING", roles);
    if (!decision.ok) throw new ClaimError(decision.reason);
    const claim: LiveClaim = {
      ...existing,
      state: "WORKING",
      claimed_by: actor,
      claimed_at: now.toISOString(),
      lease_expires_at: lease,
      renewed_count: existing.state === "REVISE_REQUESTED" ? existing.renewed_count + 1 : existing.renewed_count,
    };
    writeClaim(cwd, claim);
    return { claim, action: "acquired" as const };
  });
}

export interface TransitionOptions {
  readonly cwd: string;
  readonly config: AgentFrameworkConfig;
  readonly taskId: string;
  readonly to: TaskState;
  readonly actor: string;
  readonly context?: TransitionContext;
  readonly now?: Date;
}

/** Applies a role-checked state change to an existing claim. The transition table decides who may do what. */
export function transitionClaim(options: TransitionOptions): LiveClaim {
  const { cwd, config, taskId, to, actor } = options;
  return withLock(claimPath(cwd, taskId), () => {
    const existing = readClaim(cwd, taskId);
    if (existing === null) throw new ClaimError(`no live claim for ${taskId}`);
    const decision = checkTransition(existing.state, to, actorRoles(config, actor), {
      retry_count: existing.retry_count,
      max_retries: existing.max_retries,
      ...options.context,
    });
    if (!decision.ok) throw new ClaimError(decision.reason);

    const now = options.now ?? new Date();
    const next: LiveClaim = {
      ...existing,
      state: to,
      retry_count: to === "REVISE_REQUESTED" ? existing.retry_count + 1 : existing.retry_count,
      lease_expires_at: isTerminal(to) ? null : existing.lease_expires_at,
      claimed_at: existing.claimed_at,
    };
    if (to === "WORKING") {
      next.claimed_by = actor;
      next.lease_expires_at = addMinutes(now, DEFAULT_LEASE_MINUTES);
      next.renewed_count = existing.renewed_count + 1;
    }
    writeClaim(cwd, next);
    return next;
  });
}

/**
 * A builder's readiness check found a blocker: SUBMITTED -> INPUT_REQUIRED. Creates the claim record
 * (unowned) when the builder has not claimed the task yet, so the question is visible to everyone.
 */
export function requestInput(options: {
  readonly cwd: string;
  readonly config: AgentFrameworkConfig;
  readonly taskId: string;
  readonly actor: string;
  readonly question: string;
  readonly now?: Date;
}): LiveClaim {
  const { cwd, config, taskId, actor } = options;
  const now = options.now ?? new Date();
  return withLock(claimPath(cwd, taskId), () => {
    const existing = readClaim(cwd, taskId);
    const from = existing === null ? "SUBMITTED" : existing.state;
    const decision = checkTransition(from, "INPUT_REQUIRED", actorRoles(config, actor), { reason_recorded: options.question.trim() !== "" });
    if (!decision.ok) throw new ClaimError(decision.reason);
    const next: LiveClaim = existing
      ? { ...existing, state: "INPUT_REQUIRED" }
      : {
          task_id: taskId,
          state: "INPUT_REQUIRED",
          claimed_by: null,
          claimed_at: now.toISOString(),
          lease_expires_at: null,
          renewed_count: 0,
          retry_count: 0,
          max_retries: DEFAULT_MAX_RETRIES,
          failure_signatures: [],
        };
    writeClaim(cwd, next);
    return next;
  });
}

// --- failure signatures (2-strike stop) --------------------------------------------------------

const ANSI = /\u001b\[[0-9;]*m/g;

/** The first line of tool output that looks like the error, or else the first non-empty line. */
export function firstErrorLine(output: string): string {
  const lines = output.replace(ANSI, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /error|fail|✖|×|cannot|not found|unexpected/i.test(line)) ?? lines[0] ?? "";
}

/** sha256(check_id + ":" + normalised first error line). Digits and whitespace are normalised so a moving line number is the same failure. */
export function failureSignature(checkId: string, errorLine: string): string {
  const normalised = errorLine
    .replace(ANSI, "")
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return createHash("sha256").update(`${checkId}:${normalised}`).digest("hex");
}

export interface FailureOutcome {
  readonly claim: LiveClaim;
  readonly signature: string;
  /** True when the same signature has now been seen twice and the task moved to FAILED. */
  readonly stopped: boolean;
}

export function recordFailure(options: {
  readonly cwd: string;
  readonly config: AgentFrameworkConfig;
  readonly taskId: string;
  readonly actor: string;
  readonly checkId: string;
  readonly output: string;
}): FailureOutcome {
  const { cwd, config, taskId, actor } = options;
  const signature = failureSignature(options.checkId, firstErrorLine(options.output));
  const claim = withLock(claimPath(cwd, taskId), () => {
    const existing = readClaim(cwd, taskId);
    if (existing === null) throw new ClaimError(`no live claim for ${taskId}`);
    if (existing.state !== "WORKING") throw new ClaimError(`${taskId} is ${existing.state}, not WORKING`);
    const next = { ...existing, failure_signatures: [...existing.failure_signatures, signature] };
    writeClaim(cwd, next);
    return next;
  });

  const repeats = claim.failure_signatures.filter((seen) => seen === signature).length;
  if (repeats < 2) return { claim, signature, stopped: false };
  const failed = transitionClaim({ cwd, config, taskId, to: "FAILED", actor });
  return { claim: failed, signature, stopped: true };
}

// --- messages: one file per message, so there is nothing to merge -----------------------------

export interface MessageRecord {
  readonly task_id: string;
  readonly actor: string;
  readonly kind: string;
  readonly body: string;
  readonly at: string;
}

export function writeMessage(options: {
  readonly cwd: string;
  readonly taskId: string;
  readonly actor: string;
  readonly kind: string;
  readonly body: string;
  readonly now?: Date;
}): string {
  const now = options.now ?? new Date();
  const dir = messagesDir(options.cwd, options.taskId);
  mkdirSync(dir, { recursive: true });
  const actor = options.actor.replace(/[^A-Za-z0-9._-]/g, "_");
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `${stamp}-${actor}-${randomBytes(3).toString("hex")}.json`);
  const record: MessageRecord = { task_id: options.taskId, actor: options.actor, kind: options.kind, body: options.body, at: now.toISOString() };
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  return path;
}

export function listMessages(cwd: string, taskId: string): MessageRecord[] {
  const dir = messagesDir(cwd, taskId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as MessageRecord);
}

// --- local validation reports, cited by hash in a verdict --------------------------------------

export const reportPath = (cwd: string, taskId: string, headSha: string): string =>
  join(reportsDir(cwd), `${safeTaskId(taskId)}-${headSha}.json`);

export function saveReport(cwd: string, report: ValidationReport): string {
  const path = reportPath(cwd, report.task_id, report.head_sha);
  mkdirSync(reportsDir(cwd), { recursive: true });
  writeAtomic(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}

export function readReport(cwd: string, taskId: string, headSha: string): ValidationReport | null {
  const path = reportPath(cwd, taskId, headSha);
  if (!existsSync(path)) return null;
  const parsed = ValidationReportSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new ClaimError(`stored report for ${taskId} is invalid`);
  return parsed.data;
}
