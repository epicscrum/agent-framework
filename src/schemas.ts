import { z } from "zod/v4";
import { DOCS_HARNESS_IDS, DOCS_PROVIDER_IDS } from "./docs/providers.js";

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

export const AgentFrameworkConfigSchema = z.object({
  topology: TopologyIdSchema,
  docs: DocsConfigSchema.optional(),
  roles: z.object({
    architect: z.string().min(1),
    builder: z.string().min(1),
    verifier: z.string().min(1),
    release: z.string().min(1),
  }),
  concurrency: z.object({
    mode: z.enum(["standard-branch", "isolated-worktree", "sharded-worktrees"]),
    max_parallel_builders: z.number().int().min(1),
    claim_lock_ttl_minutes: z.number().int().min(5).default(60),
  }),
  human_gate: z.enum(["pre-merge", "exception-only", "pr-review"]),
});

export type AgentFrameworkConfig = z.infer<typeof AgentFrameworkConfigSchema>;

export const TOPOLOGY_PRESETS: Record<TopologyId, AgentFrameworkConfig> = {
  "human-only": {
    topology: "human-only",
    roles: { architect: "human", builder: "human", verifier: "peer-human", release: "lead-human" },
    concurrency: { mode: "standard-branch", max_parallel_builders: 2, claim_lock_ttl_minutes: 60 },
    human_gate: "pr-review",
  },
  "human-single-ai": {
    topology: "human-single-ai",
    roles: { architect: "human", builder: "ai", verifier: "human", release: "human" },
    concurrency: { mode: "isolated-worktree", max_parallel_builders: 1, claim_lock_ttl_minutes: 60 },
    human_gate: "pre-merge",
  },
  "dual-agent-loop": {
    topology: "dual-agent-loop",
    roles: { architect: "human+ai:architect", builder: "ai:builder", verifier: "ai:auditor", release: "human-gate" },
    concurrency: { mode: "isolated-worktree", max_parallel_builders: 1, claim_lock_ttl_minutes: 60 },
    human_gate: "pre-merge",
  },
  "team-single-ai": {
    topology: "team-single-ai",
    roles: { architect: "humans", builder: "shared-ai", verifier: "peer-human", release: "lead-human" },
    concurrency: { mode: "standard-branch", max_parallel_builders: 1, claim_lock_ttl_minutes: 60 },
    human_gate: "pr-review",
  },
  "team-multi-ai": {
    topology: "team-multi-ai",
    roles: { architect: "humans+ai", builder: "paired-ais", verifier: "cross-team-ai+human", release: "release-lead" },
    concurrency: { mode: "isolated-worktree", max_parallel_builders: 4, claim_lock_ttl_minutes: 60 },
    human_gate: "pr-review",
  },
  "ai-dual-session": {
    topology: "ai-dual-session",
    roles: { architect: "ai:session-a", builder: "ai:session-b", verifier: "ai:session-a", release: "human-exception" },
    concurrency: { mode: "isolated-worktree", max_parallel_builders: 1, claim_lock_ttl_minutes: 45 },
    human_gate: "exception-only",
  },
  "ai-swarm-pipeline": {
    topology: "ai-swarm-pipeline",
    roles: { architect: "ai:triage", builder: "ai:builder-pool", verifier: "ai:verifier-pool", release: "ai:release-queue" },
    concurrency: { mode: "sharded-worktrees", max_parallel_builders: 4, claim_lock_ttl_minutes: 30 },
    human_gate: "exception-only",
  },
};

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
  lease_expires_at: z.string().datetime().nullable().optional(),
  allowed_files: z.array(z.string().min(1)).min(1),
  forbidden_touches: z.array(z.string().min(1)).default([]),
  worktree: z.string().optional(),
});

export type DispatchState = z.infer<typeof DispatchSchema>;
