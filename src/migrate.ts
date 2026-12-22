import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_FILE, ConfigError, parseConfig, serializeConfig } from "./config.js";
import { git } from "./scope.js";
import {
  DEFAULT_CHECKS,
  DEFAULT_PROTECTED_BRANCHES,
  DEFAULT_RISK_FLOORS,
  DispatchSchema,
  DocsConfigSchema,
  TOPOLOGY_PRESETS,
  TopologyIdSchema,
  type AgentFrameworkConfig,
  type CheckDef,
  type DispatchState,
  type TaskPacket,
} from "./schemas.js";
import { ID_PATTERN } from "./schemas.js";
import { packetRelPath, writePacket } from "./tasks.js";

export const LEGACY_DISPATCH_FILE = ".agents/DISPATCH.json";

export interface MigrateConfigResult {
  readonly config: AgentFrameworkConfig;
  readonly notes: readonly string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Converts a v1 config (`roles.architect/builder/verifier/release`, `concurrency`, `human_gate`) to v2.
 * Role values are carried over unchanged. In v2 they are actor ids compared with AGENT_FRAMEWORK_ACTOR,
 * so the notes ask the owner to review them.
 */
export function migrateConfigV1(text: string): MigrateConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON (${(error as Error).message})`);
  }
  if (!isObject(raw)) throw new ConfigError(`${CONFIG_FILE} is not a JSON object`);
  if (raw.schema_version === "2.0") throw new ConfigError(`${CONFIG_FILE} is already a v2 config`);

  const topology = TopologyIdSchema.safeParse(raw.topology);
  if (!topology.success) throw new ConfigError(`${CONFIG_FILE} has an unknown topology`);
  const roles = isObject(raw.roles) ? raw.roles : {};
  const preset = TOPOLOGY_PRESETS[topology.data];
  const pick = (v1: string, v2: string, fallback: string): string => {
    const value = roles[v1] ?? roles[v2];
    return typeof value === "string" && value !== "" ? value : fallback;
  };

  const notes = [
    "Role values were carried over as written. In v2 they are actor ids matched against AGENT_FRAMEWORK_ACTOR (or `human` / `human:<id>`). Review them.",
  ];
  if ("concurrency" in raw) notes.push("`concurrency` was dropped: claims now live in the git common dir and are shared by all worktrees.");
  if ("human_gate" in raw) notes.push("`human_gate` was dropped: the releaser role and server-side rulesets replace it.");

  const docs = raw.docs === undefined ? undefined : DocsConfigSchema.parse(raw.docs);
  const config: AgentFrameworkConfig = {
    schema_version: "2.0",
    topology: topology.data,
    protected_branches: [...DEFAULT_PROTECTED_BRANCHES],
    roles: {
      orchestrator: pick("architect", "orchestrator", preset.roles.orchestrator),
      builder: pick("builder", "builder", preset.roles.builder),
      reviewer: pick("verifier", "reviewer", preset.roles.reviewer),
      releaser: pick("release", "releaser", preset.roles.releaser),
    },
    max_mode: preset.max_mode,
    risk_floors: { high: [...DEFAULT_RISK_FLOORS.high], medium: [...DEFAULT_RISK_FLOORS.medium] },
    checks: structuredClone(DEFAULT_CHECKS) as Record<string, CheckDef>,
    ...(docs === undefined ? {} : { docs }),
  };
  // Round-trip through the parser so a migrated file is always one `loadConfig` accepts.
  return { config: parseConfig(serializeConfig(config)), notes };
}

/** A path-safe task id from a legacy epic or subtask id. */
const toTaskId = (value: string): string => {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
  return cleaned === "" ? "migrated-task" : cleaned;
};

export interface MigratedDispatch {
  readonly packet: TaskPacket;
  readonly notes: readonly string[];
}

/** Converts a legacy `.agents/DISPATCH.json` to a v2 task packet. It resolves a short `base_sha` and picks a conservative mode. */
export function dispatchToPacket(cwd: string, dispatch: DispatchState): MigratedDispatch {
  const notes: string[] = [];
  const taskId = toTaskId(dispatch.subtask_id ?? dispatch.epic_id);
  if (!ID_PATTERN.test(taskId)) throw new ConfigError(`cannot derive a task id from "${dispatch.subtask_id ?? dispatch.epic_id}"`);

  const baseBranch = dispatch.base_branch ?? "main";
  let baseSha: string;
  try {
    baseSha = git(cwd, ["rev-parse", "--verify", `${dispatch.base_sha ?? baseBranch}^{commit}`]).trim();
  } catch {
    throw new ConfigError(`cannot resolve base_sha "${dispatch.base_sha ?? baseBranch}" to a commit. Fix it in ${LEGACY_DISPATCH_FILE} and retry.`);
  }
  if (dispatch.base_sha === undefined) notes.push(`No base_sha in the legacy file, so ${baseBranch} at its current tip was used.`);

  notes.push("Mode was set to dual-simple and the acceptance criterion to gate:default. Edit the packet before committing it if the task needs more.");
  const packet: TaskPacket = {
    schema_version: "2.0",
    task_id: taskId,
    ...(ID_PATTERN.test(dispatch.epic_id) ? { epic_id: dispatch.epic_id } : {}),
    mode: "dual-simple",
    base_branch: baseBranch,
    base_sha: baseSha,
    allowed_files: dispatch.allowed_files,
    forbidden_touches: dispatch.forbidden_touches,
    acceptance_criteria: [{ id: "AC-1", description: "The default gate passes (scan, typecheck, tests).", check_id: "gate:default" }],
  };
  return { packet, notes };
}

function isV2ConfigText(text: string): boolean {
  try {
    const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isObject(raw) && raw.schema_version === "2.0";
  } catch {
    return false;
  }
}

export interface MigrateOptions {
  readonly cwd: string;
  /** Overwrite an existing packet. */
  readonly force?: boolean;
}

export interface MigrateReport {
  readonly configMigrated: boolean;
  readonly packetWritten: string | null;
  readonly notes: readonly string[];
}

/** Upgrades a v1 config and a legacy DISPATCH.json in place. The legacy file is left for the owner to delete. */
export function migrateRepo(options: MigrateOptions): MigrateReport {
  const { cwd } = options;
  const notes: string[] = [];
  let configMigrated = false;
  let packetWritten: string | null = null;

  const configPath = resolve(cwd, CONFIG_FILE);
  if (existsSync(configPath)) {
    const text = readFileSync(configPath, "utf8");
    if (!isV2ConfigText(text)) {
      const result = migrateConfigV1(text);
      writeFileSync(configPath, serializeConfig(result.config), "utf8");
      configMigrated = true;
      notes.push(...result.notes);
    }
  }

  const dispatchPath = resolve(cwd, LEGACY_DISPATCH_FILE);
  if (existsSync(dispatchPath)) {
    const parsed = DispatchSchema.safeParse(JSON.parse(readFileSync(dispatchPath, "utf8")));
    if (!parsed.success) throw new ConfigError(`${LEGACY_DISPATCH_FILE} is not a valid legacy dispatch file`);
    const migrated = dispatchToPacket(cwd, parsed.data);
    const rel = packetRelPath(migrated.packet.task_id);
    if (existsSync(resolve(cwd, rel)) && options.force !== true) {
      notes.push(`${rel} already exists, so it was left alone (use --force to overwrite).`);
    } else {
      writePacket(cwd, migrated.packet);
      packetWritten = rel;
      notes.push(...migrated.notes);
    }
    notes.push(`${LEGACY_DISPATCH_FILE} was kept. Delete it once the packet is committed.`);
  }

  if (!configMigrated && packetWritten === null && notes.length === 0) notes.push("Nothing to migrate.");
  return { configMigrated, packetWritten, notes };
}
