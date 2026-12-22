import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { checkDocsMcp } from "./docs/check.js";
import { failureSignature, firstErrorLine, isLeaseExpired, readClaim, saveReport } from "./claims.js";
import { ConfigError, actorRoles, expandCheck, loadConfig, requiredCheckIds } from "./config.js";
import { matchesAny } from "./glob.js";
import { collectChangedFiles, checkScope, computeModeSignals, git, gitOrNull, heavierMode } from "./scope.js";
import {
  TaskPacketSchema,
  modeRank,
  type AgentFrameworkConfig,
  type CheckStatus,
  type ReportCheck,
  type ReportRole,
  type TaskPacket,
  type ValidationReport,
  type WaiverRecord,
} from "./schemas.js";
import {
  TaskFileError,
  WAIVERS_FILE,
  findPacketOrigin,
  listPacketIds,
  ownFileGlobs,
  packetRelPath,
  readHandoff,
  readPacket,
  readVerdict,
  readWaivers,
  waiverCovers,
} from "./tasks.js";

export class ValidateError extends Error {
  override readonly name = "ValidateError";
}

export interface CommandResult {
  readonly status: number | null;
  readonly output: string;
}

export type CommandRunner = (command: string, cwd: string) => CommandResult;

/** Runs a configured check command. Commands only ever come from the config, never from a packet. */
export const shellRunner: CommandRunner = (command, cwd) => {
  const result = spawnSync(command, { cwd, shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
};

export interface ValidateOptions {
  readonly cwd?: string;
  readonly taskId?: string;
  /** CI mode: no live claim, no uncommitted packet, role is always `ci`. */
  readonly ci?: boolean;
  /** Role this report is produced under. Must be held by the actor, except in CI. Defaults to `builder`. */
  readonly role?: Exclude<ReportRole, "ci">;
  /** Defaults to the AGENT_FRAMEWORK_ACTOR environment variable. */
  readonly actor?: string;
  readonly runner?: CommandRunner;
  readonly now?: Date;
  /** Write the report to the local agent-reports store (default true outside CI). */
  readonly save?: boolean;
}

export const ACTOR_ENV = "AGENT_FRAMEWORK_ACTOR";

// --- report hashing ----------------------------------------------------------------------------

/** JSON with object keys sorted at every level, so a hash does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeReportHash(report: Omit<ValidationReport, "report_hash"> | ValidationReport): string {
  const { report_hash: _ignored, ...rest } = report as ValidationReport;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

export const verifyReportHash = (report: ValidationReport): boolean => computeReportHash(report) === report.report_hash;

// --- helpers -----------------------------------------------------------------------------------

const PASSING: readonly CheckStatus[] = ["passed", "waived", "skipped_not_configured", "skipped_not_applicable_in_ci"];

const check = (id: string, status: CheckStatus, details: string, extra: Partial<ReportCheck> = {}): ReportCheck => ({
  id,
  status,
  details,
  ...extra,
});

const pass = (id: string, details: string): ReportCheck => check(id, "passed", details);
const fail = (id: string, details: string): ReportCheck => check(id, "failed", details);

/** The parts of a packet that may not change after the orchestrator committed it. */
const frozenView = (packet: TaskPacket): unknown => ({
  mode: packet.mode,
  allowed_files: packet.allowed_files,
  forbidden_touches: packet.forbidden_touches,
  acceptance_criteria: packet.acceptance_criteria,
});

function resolveTaskId(cwd: string, requested: string | undefined): string {
  if (requested !== undefined) return requested;
  // Packets of finished tasks stay in the repo; only open ones can be "the" task.
  const ids = listPacketIds(cwd).filter((id) => {
    try {
      const verdict = readVerdict(cwd, id);
      return verdict === null || verdict.decision === "REVISE_REQUESTED";
    } catch {
      return true;
    }
  });
  if (ids.length === 1) return ids[0] as string;
  if (ids.length === 0) {
    const legacy = existsSync(resolve(cwd, ".agents", "DISPATCH.json"));
    throw new ValidateError(
      legacy
        ? "no v2 task packet found, but a legacy .agents/DISPATCH.json exists. Run `agent-framework migrate` to convert it."
        : "no task packet found under .agents/a2a/tasks/. Pass --task=<id>, or create one with `agent-framework claim --quick <files...>`."
    );
  }
  throw new ValidateError(`several task packets exist (${ids.join(", ")}). Pass --task=<id>.`);
}

function checkImmutability(cwd: string, packet: TaskPacket, ci: boolean): ReportCheck {
  const origin = findPacketOrigin(cwd, packet.base_sha, packet.task_id);
  if (origin === null) {
    return ci
      ? fail("packet_immutable", `${packetRelPath(packet.task_id)} is not committed on this branch, so its blast radius cannot be trusted in CI`)
      : pass("packet_immutable", "packet not committed yet (allowed locally, CI will require it)");
  }
  let committed: TaskPacket;
  try {
    committed = TaskPacketSchema.parse(JSON.parse(origin.text));
  } catch {
    return fail("packet_immutable", `the packet as first committed (${origin.sha.slice(0, 8)}) is not a valid v2 packet`);
  }
  if (canonicalJson(frozenView(committed)) !== canonicalJson(frozenView(packet))) {
    return fail(
      "packet_immutable",
      `allowed_files, forbidden_touches, acceptance_criteria or mode changed since the packet was committed at ${origin.sha.slice(0, 8)}`
    );
  }
  return pass("packet_immutable", `matches the packet as committed at ${origin.sha.slice(0, 8)}`);
}

function checkHandoff(cwd: string, packet: TaskPacket, head: string, ci: boolean, mode: TaskPacket["mode"]): ReportCheck {
  let handoff;
  try {
    handoff = readHandoff(cwd, packet.task_id);
  } catch (error) {
    return fail("handoff", error instanceof Error ? error.message : String(error));
  }
  if (handoff === null) {
    return ci && mode !== "solo"
      ? fail("handoff", `a ${mode} task needs a handoff before CI can pass`)
      : check("handoff", "skipped_not_configured", "no handoff written yet");
  }
  if (handoff.head_sha === head) return pass("handoff", "handoff matches HEAD");
  const isAncestor = gitOrNull(cwd, ["merge-base", "--is-ancestor", handoff.head_sha, head]) !== null;
  if (!isAncestor) return fail("handoff", `handoff head ${handoff.head_sha.slice(0, 8)} is not an ancestor of HEAD (stale)`);
  const moved = (gitOrNull(cwd, ["diff", "--name-only", "-z", "--no-renames", `${handoff.head_sha}..${head}`]) ?? "")
    .split("\0")
    .filter(Boolean);
  const own = ownFileGlobs(packet.task_id);
  const foreign = moved.filter((path) => !matchesAny(path, own, { dot: true }));
  return foreign.length === 0
    ? pass("handoff", "only task files changed since the handoff")
    : fail("handoff", `code changed after the handoff (${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? ", ..." : ""}); write a new handoff`);
}

function checkLiveClaim(cwd: string, packet: TaskPacket, actor: string, role: ReportRole, ci: boolean, now: Date): ReportCheck {
  if (ci) return check("live_claim", "skipped_not_applicable_in_ci", "claims are local and never visible to CI");
  if (role !== "builder") return check("live_claim", "skipped_not_configured", `not required for the ${role} role`);
  const claim = readClaim(cwd, packet.task_id);
  if (claim === null) return fail("live_claim", `no live claim for ${packet.task_id}. Run \`agent-framework claim ${packet.task_id}\`.`);
  if (claim.state !== "WORKING") return fail("live_claim", `claim is ${claim.state}, not WORKING`);
  if (claim.claimed_by !== actor) return fail("live_claim", `claim is held by ${claim.claimed_by}, not ${actor || "(unidentified actor)"}`);
  if (isLeaseExpired(claim, now)) return fail("live_claim", `lease expired at ${claim.lease_expires_at}; claim again to renew`);
  return pass("live_claim", `held by ${actor} until ${claim.lease_expires_at}`);
}

// --- the validator -----------------------------------------------------------------------------

export interface ValidateOutcome {
  readonly report: ValidationReport;
  readonly reportPath?: string;
  /** Extra human-readable notes that are not part of the hashed report. */
  readonly notes: readonly string[];
}

/**
 * Re-derives everything from the repository: the packet, the real diff, the config's check
 * commands. Receipts and handoffs are never taken as proof.
 */
export function validateTask(options: ValidateOptions = {}): ValidateOutcome {
  const cwd = options.cwd ?? process.cwd();
  const ci = options.ci === true;
  const now = options.now ?? new Date();
  const runner = options.runner ?? shellRunner;
  const notes: string[] = [];

  const actor = options.actor ?? process.env[ACTOR_ENV] ?? "";
  const role: ReportRole = ci ? "ci" : (options.role ?? "builder");

  let config: AgentFrameworkConfig;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    throw new ValidateError(error instanceof Error ? error.message : String(error));
  }
  const held = actorRoles(config, actor);
  if (role !== "ci" && role !== "builder" && !held.includes(role) && !held.includes("human")) {
    throw new ValidateError(
      `${actor || "(unidentified actor)"} does not hold the ${role} role in this repo, so it cannot produce a ${role} report. Set ${ACTOR_ENV}.`
    );
  }

  const taskId = resolveTaskId(cwd, options.taskId);
  let packet: TaskPacket | null;
  try {
    packet = readPacket(cwd, taskId);
  } catch (error) {
    throw new ValidateError(error instanceof TaskFileError ? error.message : String(error));
  }
  if (packet === null) throw new ValidateError(`no packet at ${packetRelPath(taskId)}`);

  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const checks: ReportCheck[] = [];

  checks.push(pass("packet_schema", `${packet.task_id} (${packet.mode})`));

  const baseIsAncestor = gitOrNull(cwd, ["merge-base", "--is-ancestor", packet.base_sha, "HEAD"]) !== null;
  checks.push(
    baseIsAncestor
      ? pass("base_sha", `${packet.base_sha.slice(0, 8)} is an ancestor of HEAD`)
      : fail("base_sha", `${packet.base_sha.slice(0, 8)} is not an ancestor of HEAD (or does not exist)`)
  );

  checks.push(checkImmutability(cwd, packet, ci));

  // Scope and mode need the real diff, which only makes sense with a valid base.
  const own = ownFileGlobs(packet.task_id);
  const changed = baseIsAncestor ? collectChangedFiles(cwd, packet.base_sha) : [];
  const codePaths = changed.map((file) => file.path).filter((path) => !matchesAny(path, own, { dot: true }));

  const forbidden = role === "builder" ? [...packet.forbidden_touches, WAIVERS_FILE] : packet.forbidden_touches;
  const scope = checkScope(changed.map((file) => file.path), packet.allowed_files, forbidden, own);
  checks.push(
    scope.ok
      ? pass("scope", `${scope.checked} changed file(s) within the blast radius`)
      : fail(
          "scope",
          `outside the blast radius: ${scope.violations.map((v) => `${v.path} (${v.reason === "forbidden" ? "forbidden" : "not in allowed_files"})`).join(", ")}`
        )
  );

  const signals = computeModeSignals(config, codePaths);
  const effectiveMode = heavierMode(packet.mode, signals.required_mode);
  if (modeRank(signals.required_mode) > modeRank(packet.mode)) {
    checks.push(
      fail("mode", `the real diff (${signals.file_count} file(s), ${signals.risk} risk) needs ${signals.required_mode}, but the packet says ${packet.mode}`)
    );
  } else if (modeRank(effectiveMode) > modeRank(config.max_mode)) {
    checks.push(fail("mode", `${effectiveMode} is above this repo's max_mode (${config.max_mode})`));
  } else {
    checks.push(pass("mode", `${packet.mode} fits ${signals.file_count} file(s) at ${signals.risk} risk`));
  }

  // Waivers: unreadable or agent-approved lines are a failure of their own.
  const waivers = readWaivers(cwd);
  checks.push(
    waivers.invalid.length === 0
      ? pass("waivers", `${waivers.valid.length} valid waiver record(s)`)
      : fail("waivers", `invalid waiver line(s) in ${WAIVERS_FILE}: ${waivers.invalid.map((w) => `#${w.line} ${w.problem}`).join("; ")}`)
  );
  const applied: WaiverRecord[] = [];
  const coveringWaiver = (gate: string): WaiverRecord | undefined =>
    waivers.valid.find((waiver) => waiverCovers(waiver, gate, packet as TaskPacket, now));
  if (packet.waiver_ref !== undefined) {
    const referenced = waivers.valid.find((waiver) => waiver.waiver_id === packet?.waiver_ref);
    if (referenced === undefined) checks.push(fail("waiver_ref", `packet cites waiver ${packet.waiver_ref}, which is not a valid record`));
    else if (new Date(referenced.expires_at).getTime() <= now.getTime()) checks.push(fail("waiver_ref", `waiver ${referenced.waiver_id} expired at ${referenced.expires_at}`));
  }

  // Configured checks: required by the mode, plus every acceptance criterion. Each command runs once.
  const wanted = new Map<string, { target_file?: string }>();
  for (const id of requiredCheckIds(config, effectiveMode)) wanted.set(id, {});
  for (const criterion of packet.acceptance_criteria) {
    wanted.set(criterion.check_id, criterion.target_file === undefined ? {} : { target_file: criterion.target_file });
  }
  const commandCache = new Map<string, CommandResult>();
  for (const [checkId, target] of wanted) {
    const waiver = coveringWaiver(checkId);
    let expanded;
    try {
      expanded = expandCheck(config, checkId, { allowed_files: packet.allowed_files, ...target });
    } catch (error) {
      checks.push(fail(checkId, error instanceof ConfigError ? error.message : String(error)));
      continue;
    }
    let failure: { output: string } | null = null;
    for (const { command } of expanded) {
      let result = commandCache.get(command);
      if (result === undefined) {
        result = runner(command, cwd);
        commandCache.set(command, result);
      }
      if (result.status !== 0) {
        failure = { output: result.output || `exit ${result.status}` };
        break;
      }
    }
    if (failure === null) {
      checks.push(pass(checkId, `${expanded.length} command(s) exited 0`));
    } else if (waiver !== undefined) {
      applied.push(waiver);
      checks.push(check(checkId, "waived", `failed, waived by ${waiver.approved_by} until ${waiver.expires_at}`));
    } else {
      checks.push({
        ...fail(checkId, failure.output.split(/\r?\n/).slice(0, 8).join("\n")),
        failure_signature: failureSignature(checkId, firstErrorLine(failure.output)),
      });
    }
  }

  checks.push(checkHandoff(cwd, packet, head, ci, effectiveMode));
  checks.push(checkLiveClaim(cwd, packet, actor, role, ci, now));

  if (role !== "builder") {
    const dirty = (gitOrNull(cwd, ["status", "--porcelain", "-z"]) ?? "").split("\0").filter(Boolean);
    checks.push(
      dirty.length === 0
        ? pass("worktree_clean", "no uncommitted changes")
        : fail("worktree_clean", `${role} reports describe a commit, but ${dirty.length} path(s) are uncommitted`)
    );
  }

  const docs = checkDocsMcp(cwd);
  if (docs) {
    checks.push(docs.ok ? pass("docs_mcp", docs.details) : fail("docs_mcp", docs.details));
    notes.push("Docs MCP servers need a one-time interactive approval in Claude Code; this check cannot see that.");
  }

  const body: Omit<ValidationReport, "report_hash"> = {
    schema_version: "2.0",
    task_id: packet.task_id,
    head_sha: head,
    produced_by: { actor: actor || "unknown", role, environment: ci ? "ci" : "local" },
    ok: checks.every((item) => PASSING.includes(item.status)),
    checks,
    waivers: applied,
  };
  const report: ValidationReport = { ...body, report_hash: computeReportHash(body) };

  let reportPath: string | undefined;
  if (!ci && options.save !== false) reportPath = saveReport(cwd, report);
  return { report, ...(reportPath === undefined ? {} : { reportPath }), notes };
}

// --- verdict support ---------------------------------------------------------------------------

export interface ReportProof {
  readonly ok: boolean;
  readonly reason: string;
}

const TRUSTED_ROLES: readonly ReportRole[] = ["ci", "reviewer", "orchestrator"];

/**
 * Decides whether a cited report can back a COMPLETED verdict: untampered, passing, for the
 * current HEAD, and produced by someone other than the builder.
 */
export function verifyReportForVerdict(report: ValidationReport | null, citedHash: string, headSha: string): ReportProof {
  if (report === null) return { ok: false, reason: "no stored validation report for this HEAD. Run `validate --role=reviewer` first." };
  if (!verifyReportHash(report)) return { ok: false, reason: "the report's hash does not match its contents (edited?)" };
  if (report.report_hash !== citedHash) return { ok: false, reason: "the cited hash does not match the stored report" };
  if (!TRUSTED_ROLES.includes(report.produced_by.role)) {
    return { ok: false, reason: `a ${report.produced_by.role} report cannot back a verdict; it must come from ci, reviewer or orchestrator` };
  }
  if (report.head_sha !== headSha) return { ok: false, reason: "the report was produced for a different commit than HEAD" };
  if (!report.ok) return { ok: false, reason: "the report is not passing" };
  return { ok: true, reason: "ok" };
}
