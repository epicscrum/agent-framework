import { z } from "zod/v4";
import { DOCS_HARNESS_IDS, DOCS_PROVIDER_IDS } from "./docs/providers.js";

// ---------------------------------------------------------------------------
// Topologies: the repo-level roster (who and what is available).
// ---------------------------------------------------------------------------

export const TOPOLOGY_IDS = [
  "human-only",
  "human-single-ai",
  "dual-agent-loop",
  "team-single-ai",
  "team-multi-ai",
  "ai-dual-session",
  "ai-swarm-pipeline",
] as const;

export type TopologyId = (typeof TOPOLOGY_IDS)[number];

export const TopologyIdSchema = z.enum(TOPOLOGY_IDS);

export const DocsProviderIdSchema = z.enum(DOCS_PROVIDER_IDS);
export const DocsHarnessIdSchema = z.enum(DOCS_HARNESS_IDS);

/**
 * Optional live-documentation MCP provisioning (EPIC-AF-005).
 * Strict on purpose: only registry provider IDs are accepted, so a config can
 * never inject its own endpoint URL.
 */
export const DocsConfigSchema = z
  .object({
    providers: z.array(DocsProviderIdSchema).default([]),
    harnesses: z.array(DocsHarnessIdSchema).default([]),
    autoDetect: z.boolean().default(true),
  })
  .strict();

export type DocsConfig = z.infer<typeof DocsConfigSchema>;

// ---------------------------------------------------------------------------
// Shared primitives.
// ---------------------------------------------------------------------------

/** Full git object name: SHA-1 (40) or SHA-256 (64) hex. Short SHAs are rejected on purpose. */
export const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const ShaSchema = z.string().regex(SHA_PATTERN, "must be a full 40 or 64 character lowercase hex git SHA");

/** Task and epic ids end up in file paths, so they are restricted to a path-safe alphabet. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TaskIdSchema = z
  .string()
  .regex(ID_PATTERN, "must be 1-64 characters of A-Z a-z 0-9 . _ - and start with a letter or digit");

/** Check ids are keys into the config `checks` map. Never a command. */
export const CHECK_ID_PATTERN = /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/;
export const CheckIdSchema = z
  .string()
  .regex(CHECK_ID_PATTERN, "must be a check id such as gate:default, not a command");

/** Relative, forward-slash glob or path: no absolute paths, no `..` segments, no NUL. */
export const RelativeGlobSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"), "must not contain NUL")
  .refine((value) => !/^([a-zA-Z]:)?[\\/]/.test(value), "must be relative, not absolute")
  .refine((value) => !value.split(/[\\/]/).includes(".."), 'must not contain ".." segments');

const IsoDateSchema = z.iso.datetime();

// ---------------------------------------------------------------------------
// Roles, modes and task states.
// ---------------------------------------------------------------------------

export const ROLE_IDS = ["orchestrator", "builder", "reviewer", "releaser"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

/** Execution modes a task packet can declare, ordered by weight. Swarm is specified but not implemented in 2.0. */
export const MODE_IDS = ["solo", "dual-simple", "a2a-complex"] as const;
export type ModeId = (typeof MODE_IDS)[number];
export const ModeSchema = z.enum(MODE_IDS);

export const modeRank = (mode: ModeId): number => MODE_IDS.indexOf(mode);

export const TASK_STATES = [
  "SUBMITTED",
  "INPUT_REQUIRED",
  "WORKING",
  "READY_FOR_AUDIT",
  "REVISE_REQUESTED",
  "COMPLETED",
  "CANCELED",
  "FAILED",
  "REJECTED",
] as const;
export type TaskState = (typeof TASK_STATES)[number];
export const TaskStateSchema = z.enum(TASK_STATES);

export const TERMINAL_STATES: readonly TaskState[] = ["COMPLETED", "CANCELED", "FAILED", "REJECTED"];
export const isTerminal = (state: TaskState): boolean => TERMINAL_STATES.includes(state);

// ---------------------------------------------------------------------------
// Repo config (agent-framework.config.json), v2.
// ---------------------------------------------------------------------------

/**
 * A named check. Packets reference these by id and never carry commands, so a packet an agent can
 * edit can never make `validate` run anything the config did not already allow.
 */
export const CheckDefSchema = z
  .object({
    command: z.string().min(1).optional(),
    /** Composite check: runs these check ids in order. */
    includes: z.array(CheckIdSchema).min(1).optional(),
    args_policy: z.enum(["none", "target_file_in_allowed"]).default("none"),
    /** Modes in which `validate` runs this check even if no acceptance criterion names it. */
    required_in_modes: z.array(ModeSchema).default([]),
  })
  .strict()
  .refine((check) => (check.command === undefined) !== (check.includes === undefined), {
    message: "a check needs exactly one of `command` or `includes`",
  });

export type CheckDef = z.infer<typeof CheckDefSchema>;

export const EnforcementSchema = z
  .object({
    claude_hook: z.boolean().default(false),
    git_hooks: z.boolean().default(false),
    /** Opt-in only: writes GateGuard env into the project's .claude/settings.json. */
    gateguard_compat: z.boolean().default(false),
  })
  .strict();

export type EnforcementConfig = z.infer<typeof EnforcementSchema>;

export const AgentFrameworkConfigSchema = z.object({
  schema_version: z.literal("2.0"),
  topology: TopologyIdSchema,
  /** Branches no builder may push to. 4-branch apps use main/develop/staging; trunk modules can use just main. */
  protected_branches: z.array(z.string().min(1)).min(1).default(["main", "develop", "staging"]),
  /** Each role maps to an agent id, or to "human" / "human:<id>". */
  roles: z.object({
    orchestrator: z.string().min(1),
    builder: z.string().min(1),
    reviewer: z.string().min(1),
    releaser: z.string().min(1),
  }),
  /** Heaviest mode a task in this repo may declare. */
  max_mode: ModeSchema,
  /** Paths that force a minimum risk class. `validate` may raise a task's mode from these, never lower it. */
  risk_floors: z.object({
    high: z.array(RelativeGlobSchema).default([]),
    medium: z.array(RelativeGlobSchema).default([]),
  }),
  checks: z.record(CheckIdSchema, CheckDefSchema),
  enforcement: EnforcementSchema.optional(),
  docs: DocsConfigSchema.optional(),
});

export type AgentFrameworkConfig = z.infer<typeof AgentFrameworkConfigSchema>;

export const DEFAULT_PROTECTED_BRANCHES = ["main", "develop", "staging"] as const;

export const DEFAULT_RISK_FLOORS = {
  high: [
    ".github/**",
    "package.json",
    "agent-framework.config.json",
    ".claude/**",
    ".githooks/**",
    ".agents/a2a/waivers.jsonl",
    "**/firestore.rules",
    "**/auth/**",
    "**/billing/**",
  ],
  medium: ["package-lock.json", "tsconfig*.json", "**/tsconfig*.json"],
} as const;

/**
 * Defaults for TypeScript repos. `gate:default` is what `claim --quick` points at. The atoms
 * only run when something references them, so a composite never runs a tool twice.
 */
export const DEFAULT_CHECKS: Readonly<Record<string, CheckDef>> = {
  codesentry: {
    // Scoped package name on purpose: a bare `codesentry` can resolve to an unrelated package on PATH.
    command: "npx @epicscrum/codesentry scan",
    args_policy: "none",
    required_in_modes: [],
  },
  typecheck: { command: "npx tsc --noEmit", args_policy: "none", required_in_modes: [] },
  test: { command: "npx vitest run", args_policy: "none", required_in_modes: [] },
  "gate:default": {
    includes: ["codesentry", "typecheck", "test"],
    args_policy: "none",
    required_in_modes: ["solo", "dual-simple", "a2a-complex"],
  },
};

const preset = (
  topology: TopologyId,
  roles: AgentFrameworkConfig["roles"],
  max_mode: ModeId
): AgentFrameworkConfig => ({
  schema_version: "2.0",
  topology,
  protected_branches: [...DEFAULT_PROTECTED_BRANCHES],
  roles,
  max_mode,
  risk_floors: { high: [...DEFAULT_RISK_FLOORS.high], medium: [...DEFAULT_RISK_FLOORS.medium] },
  checks: structuredClone(DEFAULT_CHECKS) as Record<string, CheckDef>,
});

export const TOPOLOGY_PRESETS: Record<TopologyId, AgentFrameworkConfig> = {
  "human-only": preset(
    "human-only",
    { orchestrator: "human", builder: "human", reviewer: "peer-human", releaser: "human" },
    "dual-simple"
  ),
  "human-single-ai": preset(
    "human-single-ai",
    { orchestrator: "human", builder: "ai", reviewer: "human", releaser: "human" },
    "dual-simple"
  ),
  "dual-agent-loop": preset(
    "dual-agent-loop",
    { orchestrator: "antigravity", builder: "claude-code", reviewer: "antigravity", releaser: "human" },
    "a2a-complex"
  ),
  "team-single-ai": preset(
    "team-single-ai",
    { orchestrator: "human", builder: "shared-ai", reviewer: "peer-human", releaser: "human" },
    "dual-simple"
  ),
  "team-multi-ai": preset(
    "team-multi-ai",
    { orchestrator: "human", builder: "paired-ais", reviewer: "cross-team-ai", releaser: "human" },
    "a2a-complex"
  ),
  "ai-dual-session": preset(
    "ai-dual-session",
    { orchestrator: "ai:session-a", builder: "ai:session-b", reviewer: "ai:session-a", releaser: "human" },
    "a2a-complex"
  ),
  "ai-swarm-pipeline": preset(
    "ai-swarm-pipeline",
    { orchestrator: "ai:triage", builder: "ai:builder-pool", reviewer: "ai:verifier-pool", releaser: "human" },
    "a2a-complex"
  ),
};

// ---------------------------------------------------------------------------
// Task packet: the immutable task definition, committed before work starts.
// ---------------------------------------------------------------------------

export const AcceptanceCriterionSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().min(1),
    check_id: CheckIdSchema,
    /** Only honoured when the check's args_policy is `target_file_in_allowed`. */
    target_file: RelativeGlobSchema.optional(),
  })
  .strict();

export const SubagentCallSchema = z
  .object({
    id: z.string().min(1),
    specialist: z.string().min(1),
    purpose: z.string().min(1),
    check_id: CheckIdSchema.optional(),
  })
  .strict();

export const TaskPacketSchema = z
  .object({
    schema_version: z.literal("2.0"),
    task_id: TaskIdSchema,
    epic_id: TaskIdSchema.optional(),
    mode: ModeSchema,
    base_branch: z.string().min(1),
    base_sha: ShaSchema,
    allowed_files: z.array(RelativeGlobSchema).min(1),
    forbidden_touches: z.array(RelativeGlobSchema).default([]),
    preseeded_context: z
      .array(z.object({ path: RelativeGlobSchema, symbols: z.array(z.string()).default([]) }).strict())
      .optional(),
    acceptance_criteria: z.array(AcceptanceCriterionSchema).min(1),
    subagent_calls: z.array(SubagentCallSchema).optional(),
    waiver_ref: z.string().min(1).optional(),
  })
  .strict();

export type TaskPacket = z.infer<typeof TaskPacketSchema>;

// ---------------------------------------------------------------------------
// Live claim: local, uncommitted, shared across worktrees via the git common dir.
// ---------------------------------------------------------------------------

export const LiveClaimSchema = z
  .object({
    task_id: TaskIdSchema,
    state: TaskStateSchema,
    claimed_by: z.string().min(1).nullable(),
    claimed_at: IsoDateSchema,
    lease_expires_at: IsoDateSchema.nullable(),
    renewed_count: z.number().int().min(0),
    retry_count: z.number().int().min(0),
    max_retries: z.number().int().min(1),
    /** sha256(check_id + ":" + normalised first error line). The same signature twice ends the task as FAILED. */
    failure_signatures: z.array(z.string()),
  })
  .strict();

export type LiveClaim = z.infer<typeof LiveClaimSchema>;

// ---------------------------------------------------------------------------
// Hand-off, validation report, verdict, waiver.
// ---------------------------------------------------------------------------

export const HandoffArtifactSchema = z
  .object({
    task_id: TaskIdSchema,
    actor: z.string().min(1),
    head_sha: ShaSchema,
    tree_sha: ShaSchema,
    summary: z.string().min(1),
    /** What the builder observed. Hints only: `validate` never reads these as proof. */
    hint_receipts: z
      .array(
        z
          .object({
            check: z.string().min(1),
            command: z.string().min(1),
            exit_code: z.number().int(),
            timestamp: IsoDateSchema,
          })
          .strict()
      )
      .optional(),
    open_questions: z.array(z.string()).optional(),
  })
  .strict();

export type HandoffArtifact = z.infer<typeof HandoffArtifactSchema>;

export const WaiverRecordSchema = z
  .object({
    waiver_id: z.string().min(1),
    epic_id: TaskIdSchema,
    task_id: TaskIdSchema.optional(),
    gate_name: z.string().min(1),
    reason: z.string().min(10),
    /** Waivers are a human decision. An agent id cannot satisfy this pattern. */
    approved_by: z.string().regex(/^human:[a-zA-Z0-9._-]+$/, 'must be "human:<id>"'),
    scope: z.string().min(1),
    created_at: IsoDateSchema,
    expires_at: IsoDateSchema,
  })
  .strict();

export type WaiverRecord = z.infer<typeof WaiverRecordSchema>;

export const CHECK_STATUSES = [
  "passed",
  "failed",
  "skipped_not_configured",
  "skipped_not_applicable_in_ci",
  "waived",
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const ReportCheckSchema = z
  .object({
    id: z.string().min(1),
    status: z.enum(CHECK_STATUSES),
    details: z.string(),
    failure_signature: z.string().optional(),
  })
  .strict();

export type ReportCheck = z.infer<typeof ReportCheckSchema>;

export const REPORT_ROLES = ["ci", "reviewer", "orchestrator", "builder"] as const;
export type ReportRole = (typeof REPORT_ROLES)[number];

export const ValidationReportSchema = z
  .object({
    schema_version: z.literal("2.0"),
    task_id: z.string().min(1),
    head_sha: ShaSchema,
    produced_by: z
      .object({
        actor: z.string().min(1),
        role: z.enum(REPORT_ROLES),
        environment: z.enum(["ci", "local"]),
      })
      .strict(),
    ok: z.boolean(),
    checks: z.array(ReportCheckSchema),
    waivers: z.array(WaiverRecordSchema),
    report_hash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type ValidationReport = z.infer<typeof ValidationReportSchema>;

export const VERDICT_DECISIONS = ["COMPLETED", "REVISE_REQUESTED", "REJECTED", "FAILED"] as const;

export const ReviewVerdictSchema = z
  .object({
    task_id: TaskIdSchema,
    reviewer: z.string().min(1),
    head_sha: ShaSchema,
    validation_report_hash: z.string().regex(/^[0-9a-f]{64}$/),
    decision: z.enum(VERDICT_DECISIONS),
    notes: z.string(),
  })
  .strict();

export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

// ---------------------------------------------------------------------------
// State transitions: who may move a task, and what must be true first.
// ---------------------------------------------------------------------------

export const ACTOR_ROLES = ["orchestrator", "builder", "reviewer", "human"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export interface TransitionRule {
  /** `null` is the start: no live claim exists yet and the committed packet is the SUBMITTED task. */
  readonly from: TaskState | null;
  readonly to: TaskState;
  readonly actors: readonly ActorRole[];
  readonly guard: string;
}

const NON_TERMINAL: readonly TaskState[] = TASK_STATES.filter((state) => !isTerminal(state));

export const TRANSITION_TABLE: readonly TransitionRule[] = [
  { from: null, to: "SUBMITTED", actors: ["orchestrator", "human", "builder"], guard: "valid TaskPacket (builder only for a Mode 1 quick claim)" },
  { from: "SUBMITTED", to: "INPUT_REQUIRED", actors: ["builder"], guard: "concrete question recorded" },
  { from: "SUBMITTED", to: "REJECTED", actors: ["builder"], guard: "concrete reason recorded" },
  { from: "SUBMITTED", to: "WORKING", actors: ["builder"], guard: "lease acquired" },
  { from: "INPUT_REQUIRED", to: "SUBMITTED", actors: ["orchestrator", "human"], guard: "question answered" },
  { from: "WORKING", to: "READY_FOR_AUDIT", actors: ["builder"], guard: "handoff written for the current head_sha" },
  { from: "WORKING", to: "FAILED", actors: ["builder", "orchestrator"], guard: "same failure signature twice, or unrecoverable error" },
  { from: "READY_FOR_AUDIT", to: "REVISE_REQUESTED", actors: ["reviewer", "orchestrator", "human"], guard: "retry_count < max_retries" },
  { from: "READY_FOR_AUDIT", to: "REJECTED", actors: ["reviewer", "orchestrator", "human"], guard: "scope rejection recorded in the verdict" },
  { from: "READY_FOR_AUDIT", to: "FAILED", actors: ["reviewer", "orchestrator", "human"], guard: "retry_count >= max_retries, or unrecoverable failure recorded in the verdict" },
  { from: "READY_FOR_AUDIT", to: "COMPLETED", actors: ["reviewer", "orchestrator", "human"], guard: "passing report produced by ci, reviewer or orchestrator (never builder), or a valid human waiver" },
  { from: "REVISE_REQUESTED", to: "WORKING", actors: ["builder"], guard: "lease renewed" },
  ...NON_TERMINAL.map(
    (from): TransitionRule => ({ from, to: "CANCELED", actors: ["orchestrator", "human"], guard: "reason recorded" })
  ),
];

/** Facts the caller has verified. The table only decides whether they are required. */
export interface TransitionContext {
  readonly retry_count?: number;
  readonly max_retries?: number;
  /** A handoff for the current head_sha exists. */
  readonly handoff_current?: boolean;
  /** A passing ValidationReport from ci/reviewer/orchestrator is cited, or a valid human waiver covers it. */
  readonly passing_report_or_waiver?: boolean;
  /** The reason or question text was recorded. */
  readonly reason_recorded?: boolean;
}

export interface TransitionDecision {
  readonly ok: boolean;
  readonly reason: string;
}

export function checkTransition(
  from: TaskState | null,
  to: TaskState,
  actors: readonly ActorRole[],
  context: TransitionContext = {}
): TransitionDecision {
  const rule = TRANSITION_TABLE.find((candidate) => candidate.from === from && candidate.to === to);
  if (!rule) return { ok: false, reason: `no transition ${from ?? "(none)"} -> ${to}` };
  if (!actors.some((actor) => rule.actors.includes(actor))) {
    return { ok: false, reason: `${from ?? "(none)"} -> ${to} needs one of: ${rule.actors.join(", ")}` };
  }

  const retries = context.retry_count ?? 0;
  const maxRetries = context.max_retries ?? Number.POSITIVE_INFINITY;
  if (to === "REVISE_REQUESTED" && !(retries < maxRetries)) {
    return { ok: false, reason: "retry budget exhausted (retry_count >= max_retries)" };
  }
  if (from === "READY_FOR_AUDIT" && to === "FAILED" && context.reason_recorded !== true && !(retries >= maxRetries)) {
    return { ok: false, reason: "FAILED from READY_FOR_AUDIT needs retries exhausted or a recorded reason" };
  }
  if (to === "READY_FOR_AUDIT" && context.handoff_current !== true) {
    return { ok: false, reason: "no handoff recorded for the current head_sha" };
  }
  if (to === "COMPLETED" && context.passing_report_or_waiver !== true) {
    return { ok: false, reason: "COMPLETED needs a passing report from ci/reviewer/orchestrator or a valid human waiver" };
  }
  if ((to === "INPUT_REQUIRED" || to === "REJECTED" || to === "CANCELED") && context.reason_recorded !== true) {
    return { ok: false, reason: `${to} needs a recorded reason or question` };
  }
  return { ok: true, reason: "ok" };
}

// ---------------------------------------------------------------------------
// Legacy v1 DISPATCH.json, kept only so `migrate` can read it.
// ---------------------------------------------------------------------------

export const DispatchStatusSchema = z.enum([
  "QUEUED",
  "CLAIMED",
  "IN_PROGRESS",
  "READY_FOR_AUDIT",
  "COMPLETED",
  "REVISE_REQUESTED",
]);

export const DispatchSchema = z.object({
  epic_id: z.string().min(1),
  subtask_id: z.string().min(1).optional(),
  status: DispatchStatusSchema,
  claimed_by: z.string().nullable().optional(),
  lease_expires_at: z.iso.datetime().nullable().optional(),
  base_branch: z.string().min(1).optional(),
  base_sha: z.string().min(7).optional(),
  allowed_files: z.array(z.string().min(1)).min(1),
  forbidden_touches: z.array(z.string().min(1)).default([]),
  worktree: z.string().optional(),
});

export type DispatchState = z.infer<typeof DispatchSchema>;
