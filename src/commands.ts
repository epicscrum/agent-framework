import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ClaimError,
  claimTask,
  readClaim,
  readReport,
  requestInput,
  transitionClaim,
  writeMessage,
  type ClaimResult,
} from "./claims.js";
import {
  CONFIG_FILE,
  ConfigError,
  actorRoles,
  isHuman,
  loadConfig,
  serializeConfig,
} from "./config.js";
import { matchesAny } from "./glob.js";
import { provisionDocs, type ProvisionReport } from "./docs/provision.js";
import { DOCS_HARNESS_IDS, DOCS_PROVIDER_IDS } from "./docs/providers.js";
import { provisionHooks, type HooksReport } from "./hooks.js";
import { syncManagedBlockFile } from "./managed-block.js";
import { collectChangedFiles, computeModeSignals, git } from "./scope.js";
import {
  DocsConfigSchema,
  TOPOLOGY_PRESETS,
  VERDICT_DECISIONS,
  isTerminal,
  type AgentFrameworkConfig,
  type DocsConfig,
  type EnforcementConfig,
  ValidationReportSchema,
  type ReviewVerdict,
  type TaskPacket,
  type TopologyId,
  type ValidationReport,
  type WaiverRecord,
} from "./schemas.js";
import {
  appendWaiver,
  isPacketCommitted,
  listPacketIds,
  ownFileGlobs,
  readPacket,
  readWaivers,
  writeHandoff,
  writePacket,
  writeVerdict,
} from "./tasks.js";
import { ACTOR_ENV, verifyReportForVerdict } from "./validate.js";
import { VERSION } from "./version.js";

export const PACKAGE_NAME = "@epicscrum/agent-framework";

export class CommandError extends Error {
  override readonly name = "CommandError";
}

/** The actor for this process. Empty when AGENT_FRAMEWORK_ACTOR is unset, which every command treats as a restricted builder. */
export const currentActor = (): string => process.env[ACTOR_ENV] ?? "";

const requireActor = (actor: string): string => {
  if (actor.trim() === "") {
    throw new CommandError(`Set ${ACTOR_ENV} to your agent id (or human:<id> if you are the repo owner) before running this command.`);
  }
  return actor;
};

const splitList = (value: string): string[] => value.split(",").map((item) => item.trim()).filter(Boolean);

// --- init / switch / sync ---------------------------------------------------------------------

export interface InitOptions {
  readonly cwd: string;
  readonly topology: TopologyId;
  readonly harnesses?: string;
  readonly providers?: string;
  /** Turn on the Claude PreToolUse hook and git hooks. `false` turns both off; `undefined` keeps what the config says. */
  readonly hooks?: boolean;
  readonly gateguardCompat?: boolean;
  readonly force?: boolean;
}

export interface ProfileReport {
  readonly docs: ProvisionReport;
  readonly hooks: HooksReport | null;
}

function resolveDocs(existing: DocsConfig | undefined, harnesses: string | undefined, providers: string | undefined): DocsConfig | undefined {
  if (harnesses === undefined && providers === undefined) return existing;
  const parsed = DocsConfigSchema.safeParse({
    ...(existing ?? {}),
    ...(harnesses !== undefined ? { harnesses: splitList(harnesses) } : {}),
    ...(providers !== undefined ? { providers: splitList(providers) } : {}),
  });
  if (!parsed.success) {
    throw new CommandError(
      `Invalid --harnesses/--providers (${parsed.error.issues[0]?.message ?? "unknown value"}).\n` +
        `  Harnesses: ${DOCS_HARNESS_IDS.join(", ")}\n  Providers: ${DOCS_PROVIDER_IDS.join(", ")}`
    );
  }
  return parsed.data;
}

function resolveEnforcement(existing: EnforcementConfig | undefined, options: InitOptions): EnforcementConfig | undefined {
  if (options.hooks === undefined && options.gateguardCompat === undefined) return existing;
  const base: EnforcementConfig = existing ?? { claude_hook: false, git_hooks: false, gateguard_compat: false };
  return {
    claude_hook: options.hooks ?? base.claude_hook,
    git_hooks: options.hooks ?? base.git_hooks,
    gateguard_compat: options.gateguardCompat ?? base.gateguard_compat,
  };
}

function writeProfile(cwd: string, config: AgentFrameworkConfig, force: boolean, hadEnforcement: boolean): ProfileReport {
  // Provision first: it plans every file before writing, so a malformed MCP config aborts the run cleanly.
  const docs = provisionDocs({ cwd, docs: config.docs, version: VERSION, force });
  const hooks = config.enforcement !== undefined || hadEnforcement
    ? provisionHooks({ cwd, enforcement: config.enforcement, force })
    : null;

  writeFileSync(resolve(cwd, CONFIG_FILE), serializeConfig(config), "utf8");

  const managedDir = resolve(cwd, ".agents", "managed", "agent-framework");
  mkdirSync(managedDir, { recursive: true });
  const workflowDoc = [
    `# @epicscrum/agent-framework — Active Topology: \`${config.topology}\``,
    "",
    `- **Orchestrator:** ${config.roles.orchestrator}`,
    `- **Builder:** ${config.roles.builder}`,
    `- **Reviewer:** ${config.roles.reviewer}`,
    `- **Releaser:** ${config.roles.releaser}`,
    `- **Max mode:** ${config.max_mode}`,
    `- **Protected branches:** ${config.protected_branches.join(", ")}`,
  ].join("\n");
  writeFileSync(resolve(managedDir, "workflow.md"), workflowDoc + "\n", "utf8");

  syncManagedBlockFile(resolve(cwd, "AGENTS.md"), PACKAGE_NAME, VERSION, [
    `- **Workflow Topology:** \`${config.topology}\` — see \`.agents/managed/agent-framework/workflow.md\`.`,
    ...docs.agentsLines,
  ]);
  return { docs, hooks };
}

/** `init` and `switch`: apply a topology preset, keeping the repo's checks, risk floors, branches, enforcement and docs. */
export function initProject(options: InitOptions): ProfileReport {
  const { cwd } = options;
  const existing = existsSync(resolve(cwd, CONFIG_FILE)) ? loadConfig(cwd) : undefined;
  const preset = TOPOLOGY_PRESETS[options.topology];
  const docs = resolveDocs(existing?.docs, options.harnesses, options.providers);
  const enforcement = resolveEnforcement(existing?.enforcement, options);

  const config: AgentFrameworkConfig = {
    ...preset,
    ...(existing ? { protected_branches: existing.protected_branches, risk_floors: existing.risk_floors, checks: existing.checks } : {}),
    ...(enforcement ? { enforcement } : {}),
    ...(docs ? { docs } : {}),
  };
  return writeProfile(cwd, config, options.force === true, existing?.enforcement !== undefined);
}

/** `sync`: re-apply the repo's own config to the files it manages. */
export function syncProject(options: { readonly cwd: string; readonly force?: boolean }): ProfileReport {
  if (!existsSync(resolve(options.cwd, CONFIG_FILE))) {
    throw new CommandError(`Missing ${CONFIG_FILE} — run \`npx ${PACKAGE_NAME} init\` first.`);
  }
  const config = loadConfig(options.cwd);
  return writeProfile(options.cwd, config, options.force === true, config.enforcement !== undefined);
}

// --- claim -------------------------------------------------------------------------------------

const QUICK_FILE = /^[A-Za-z0-9_@.][A-Za-z0-9_@./-]*$/;

export interface QuickClaimResult extends ClaimResult {
  readonly packet: TaskPacket;
}

/**
 * Mode 1: the builder opens its own solo task. The guard recomputes file count and risk from the
 * real diff, so a "quick" claim cannot be used to start medium or high risk work.
 */
export function quickClaim(options: { readonly cwd: string; readonly files: readonly string[]; readonly actor: string; readonly now?: Date }): QuickClaimResult {
  const { cwd } = options;
  const actor = requireActor(options.actor);
  const config = loadConfig(cwd);
  if (options.files.length === 0) throw new CommandError("claim --quick needs at least one file path.");
  for (const file of options.files) {
    if (!QUICK_FILE.test(file) || file.split("/").includes("..")) {
      throw new CommandError(`"${file}" is not a plain relative path. Quick claims take repo-relative file paths, not patterns.`);
    }
  }
  if (!("gate:default" in config.checks)) {
    throw new CommandError(`${CONFIG_FILE} has no "gate:default" check, which quick claims depend on. Add one or write a packet by hand.`);
  }

  const baseSha = git(cwd, ["rev-parse", "HEAD"]).trim();
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (config.protected_branches.includes(branch)) {
    throw new CommandError(`${branch} is a protected branch. Create a feature branch first, then claim.`);
  }

  // Everything the diff already touches counts too: a quick claim cannot hide earlier changes.
  const alreadyChanged = collectChangedFiles(cwd, baseSha).map((file) => file.path).filter((path) => !path.startsWith(".agents/a2a/"));
  const touched = [...new Set([...options.files, ...alreadyChanged])];
  const signals = computeModeSignals(config, touched);
  if (touched.length > 2 || signals.required_mode !== "solo") {
    throw new CommandError(
      `This is not a quick task: ${touched.length} file(s) at ${signals.risk} risk need ${signals.required_mode === "solo" ? "dual-simple" : signals.required_mode}. ` +
        "Ask the orchestrator to write and commit a task packet, then `claim <taskId>`."
    );
  }

  const now = options.now ?? new Date();
  const stamp = createHash("sha256").update(`${now.toISOString()}${randomBytes(4).toString("hex")}`).digest("hex").slice(0, 8);
  const packet: TaskPacket = {
    schema_version: "2.0",
    task_id: `quick-${stamp}`,
    mode: "solo",
    base_branch: branch,
    base_sha: baseSha,
    allowed_files: [...options.files],
    forbidden_touches: [],
    acceptance_criteria: [{ id: "AC-1", description: "The default gate passes.", check_id: "gate:default" }],
  };
  writePacket(cwd, packet);
  const result = claimTask({ cwd, config, packet, actor, packetCommitted: false, now });
  return { ...result, packet };
}

/** `claim <taskId>`: acquire, renew or take over the lease on a committed (or, in solo mode, uncommitted) packet. */
export function claimExisting(options: { readonly cwd: string; readonly taskId: string; readonly actor: string; readonly now?: Date }): QuickClaimResult {
  const { cwd, taskId } = options;
  const actor = requireActor(options.actor);
  const config = loadConfig(cwd);
  const packet = readPacket(cwd, taskId);
  if (packet === null) {
    const known = listPacketIds(cwd);
    throw new CommandError(`No packet for "${taskId}".${known.length ? ` Known tasks: ${known.join(", ")}.` : ""}`);
  }
  const result = claimTask({
    cwd,
    config,
    packet,
    actor,
    packetCommitted: isPacketCommitted(cwd, taskId),
    ...(options.now ? { now: options.now } : {}),
  });
  return { ...result, packet };
}

// --- readiness (plan readiness check) ---------------------------------------------------------

export function readinessAccept(options: { readonly cwd: string; readonly taskId: string; readonly actor: string }): string {
  const actor = requireActor(options.actor);
  const config = loadConfig(options.cwd);
  if (!actorRoles(config, actor).includes("builder")) throw new CommandError(`${actor} does not hold the builder role, so it cannot accept readiness.`);
  if (readPacket(options.cwd, options.taskId) === null) throw new CommandError(`No packet for "${options.taskId}".`);
  return writeMessage({ cwd: options.cwd, taskId: options.taskId, actor, kind: "READINESS_ACCEPTED", body: "Plan accepted; ready to claim." });
}

/** The builder cannot proceed: record a concrete question and move the task to INPUT_REQUIRED. */
export function readinessAsk(options: { readonly cwd: string; readonly taskId: string; readonly actor: string; readonly question: string }): string {
  const actor = requireActor(options.actor);
  const config = loadConfig(options.cwd);
  if (readPacket(options.cwd, options.taskId) === null) throw new CommandError(`No packet for "${options.taskId}".`);
  requestInput({ cwd: options.cwd, config, taskId: options.taskId, actor, question: options.question });
  return writeMessage({ cwd: options.cwd, taskId: options.taskId, actor, kind: "INPUT_REQUIRED", body: options.question });
}

/** The orchestrator (or a human) answers a question: INPUT_REQUIRED -> SUBMITTED. */
export function readinessAnswer(options: { readonly cwd: string; readonly taskId: string; readonly actor: string; readonly answer: string }): string {
  const actor = requireActor(options.actor);
  const config = loadConfig(options.cwd);
  transitionClaim({ cwd: options.cwd, config, taskId: options.taskId, to: "SUBMITTED", actor });
  return writeMessage({ cwd: options.cwd, taskId: options.taskId, actor, kind: "ANSWER", body: options.answer });
}

// --- handoff -----------------------------------------------------------------------------------

export function createHandoff(options: { readonly cwd: string; readonly taskId: string; readonly actor: string; readonly summary: string }) {
  const { cwd, taskId } = options;
  const actor = requireActor(options.actor);
  const config = loadConfig(cwd);
  const packet = readPacket(cwd, taskId);
  if (packet === null) throw new CommandError(`No packet for "${taskId}".`);
  const claim = readClaim(cwd, taskId);
  if (claim === null || claim.state !== "WORKING" || claim.claimed_by !== actor) {
    throw new CommandError(`${actor} does not hold a WORKING claim on ${taskId}.`);
  }

  const own = ownFileGlobs(taskId);
  const uncommitted = collectChangedFiles(cwd, git(cwd, ["rev-parse", "HEAD"]).trim())
    .filter((file) => !file.sources.every((source) => source === "committed"))
    .map((file) => file.path)
    .filter((path) => !matchesAny(path, own, { dot: true }));
  if (uncommitted.length > 0) {
    throw new CommandError(`Commit your work before handing off; uncommitted: ${uncommitted.slice(0, 5).join(", ")}${uncommitted.length > 5 ? ", ..." : ""}`);
  }

  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const tree = git(cwd, ["rev-parse", "HEAD^{tree}"]).trim();
  const path = writeHandoff(cwd, { task_id: taskId, actor, head_sha: head, tree_sha: tree, summary: options.summary });
  const next = transitionClaim({ cwd, config, taskId, to: "READY_FOR_AUDIT", actor, context: { handoff_current: true } });
  return { path, claim: next, head };
}

// --- waivers -----------------------------------------------------------------------------------

export const MAX_WAIVER_DAYS = 30;

export function addWaiver(options: {
  readonly cwd: string;
  readonly actor: string;
  readonly epicId: string;
  readonly taskId?: string;
  readonly gate: string;
  readonly reason: string;
  readonly scope: string;
  readonly days: number;
  readonly now?: Date;
}): WaiverRecord {
  const actor = requireActor(options.actor);
  if (!isHuman(actor) || actor === "human") {
    throw new CommandError(`Waivers are a human decision. Set ${ACTOR_ENV}=human:<your-id> to record one.`);
  }
  if (!(options.days > 0) || options.days > MAX_WAIVER_DAYS) {
    throw new CommandError(`A waiver must expire within ${MAX_WAIVER_DAYS} days.`);
  }
  const now = options.now ?? new Date();
  const waiver: WaiverRecord = {
    waiver_id: `W-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex")}`,
    epic_id: options.epicId,
    ...(options.taskId === undefined ? {} : { task_id: options.taskId }),
    gate_name: options.gate,
    reason: options.reason,
    approved_by: actor,
    scope: options.scope,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + options.days * 86_400_000).toISOString(),
  };
  appendWaiver(options.cwd, waiver);
  return waiver;
}

export const listWaivers = (cwd: string) => readWaivers(cwd);

// --- verdict -----------------------------------------------------------------------------------

export function recordVerdict(options: {
  readonly cwd: string;
  readonly taskId: string;
  readonly actor: string;
  readonly decision: string;
  readonly notes: string;
  /** A report produced elsewhere, such as the CI artifact. Defaults to the locally stored report for HEAD. */
  readonly reportFile?: string;
}): { readonly verdict: ReviewVerdict; readonly path: string; readonly transitioned: boolean } {
  const { cwd, taskId } = options;
  const actor = requireActor(options.actor);
  const config = loadConfig(cwd);
  const decision = VERDICT_DECISIONS.find((candidate) => candidate === options.decision);
  if (decision === undefined) throw new CommandError(`Unknown decision "${options.decision}". Use one of: ${VERDICT_DECISIONS.join(", ")}.`);
  if (readPacket(cwd, taskId) === null) throw new CommandError(`No packet for "${taskId}".`);

  const roles = actorRoles(config, actor);
  if (!roles.some((role) => role === "reviewer" || role === "orchestrator" || role === "human")) {
    throw new CommandError(`${actor} holds no reviewing role in this repo, so it cannot record a verdict.`);
  }
  const claim = readClaim(cwd, taskId);
  if (claim !== null && claim.claimed_by === actor && !isHuman(actor)) {
    throw new CommandError("A builder cannot review its own task.");
  }

  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  let report: ValidationReport | null;
  if (options.reportFile !== undefined) {
    const parsed = ValidationReportSchema.safeParse(JSON.parse(readFileSync(resolve(cwd, options.reportFile), "utf8")));
    if (!parsed.success) throw new CommandError(`${options.reportFile} is not a v2 validation report.`);
    report = parsed.data;
  } else {
    report = readReport(cwd, taskId, head);
  }
  if (report !== null && report.task_id !== taskId) throw new CommandError(`That report is for ${report.task_id}, not ${taskId}.`);
  if (decision === "COMPLETED") {
    const proof = verifyReportForVerdict(report, report?.report_hash ?? "", head);
    if (!proof.ok) throw new CommandError(`Cannot complete ${taskId}: ${proof.reason}`);
  }

  const verdict: ReviewVerdict = {
    task_id: taskId,
    reviewer: actor,
    head_sha: head,
    validation_report_hash: report?.report_hash ?? "0".repeat(64),
    decision,
    notes: options.notes,
  };

  // Move the claim first: if the table refuses, no verdict file is left behind.
  let transitioned = false;
  if (claim !== null && !isTerminal(claim.state)) {
    try {
      transitionClaim({
        cwd,
        config,
        taskId,
        to: decision,
        actor,
        context: { passing_report_or_waiver: decision === "COMPLETED", reason_recorded: options.notes.trim() !== "" },
      });
      transitioned = true;
    } catch (error) {
      if (!(error instanceof ClaimError)) throw error;
      throw new CommandError(`Cannot record ${decision} for ${taskId}: ${error.message}`);
    }
  }
  const path = writeVerdict(cwd, verdict);
  return { verdict, path, transitioned };
}

export { ConfigError };
