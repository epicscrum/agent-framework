import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { matchesAny } from "./glob.js";
import {
  AgentFrameworkConfigSchema,
  TOPOLOGY_PRESETS,
  type ActorRole,
  type AgentFrameworkConfig,
  type ModeId,
  type TopologyId,
} from "./schemas.js";

export const CONFIG_FILE = "agent-framework.config.json";

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Arguments appended to a check command must look like a plain relative path, never shell syntax. */
const SAFE_ARGUMENT = /^[A-Za-z0-9_@./][A-Za-z0-9_@./-]*$/;

const firstIssue = (error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string => {
  const issue = error.issues[0];
  if (!issue) return "invalid";
  const path = issue.path.map(String).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
};

export function validateChecks(config: AgentFrameworkConfig): void {
  for (const [id, check] of Object.entries(config.checks)) {
    if (check.includes) {
      if (check.args_policy !== "none") {
        throw new ConfigError(`check "${id}" is a composite, so args_policy must be "none" (set it on the atoms it includes)`);
      }
      for (const included of check.includes) {
        if (!(included in config.checks)) {
          throw new ConfigError(`check "${id}" includes unknown check "${included}"`);
        }
      }
    }
  }
  // Cycle detection: expanding every check surfaces a loop as an error.
  for (const id of Object.keys(config.checks)) {
    visit(config, id, [], undefined, new Set());
  }
}

export function parseConfig(text: string, source: string = CONFIG_FILE): AgentFrameworkConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new ConfigError(`${source} is not valid JSON (${(error as Error).message})`);
  }
  if (typeof raw === "object" && raw !== null && !("schema_version" in raw)) {
    throw new ConfigError(
      `${source} has no schema_version, so it looks like a v1 file. Run \`npx @epicscrum/agent-framework migrate\` to upgrade it.`
    );
  }
  const parsed = AgentFrameworkConfigSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`${source} is invalid (${firstIssue(parsed.error)})`);
  validateChecks(parsed.data);
  return parsed.data;
}

export function readConfigText(cwd: string): string | null {
  const path = resolve(cwd, CONFIG_FILE);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Loads and validates `agent-framework.config.json`. Throws `ConfigError` when it is missing or invalid. */
export function loadConfig(cwd: string): AgentFrameworkConfig {
  const text = readConfigText(cwd);
  if (text === null) {
    throw new ConfigError(`${CONFIG_FILE} not found. Run \`npx @epicscrum/agent-framework init\` first.`);
  }
  return parseConfig(text);
}

export const serializeConfig = (config: AgentFrameworkConfig): string => `${JSON.stringify(config, null, 2)}\n`;

export function defaultConfig(topology: TopologyId): AgentFrameworkConfig {
  return structuredClone(TOPOLOGY_PRESETS[topology]);
}

// ---------------------------------------------------------------------------
// Check resolution: check id -> concrete commands. Packets can only name ids.
// ---------------------------------------------------------------------------

export interface ExpandedCheck {
  /** The atom check id that produced this command. */
  readonly id: string;
  readonly command: string;
}

export interface CheckTarget {
  readonly target_file?: string;
  readonly allowed_files: readonly string[];
}

function visit(
  config: AgentFrameworkConfig,
  id: string,
  stack: readonly string[],
  target: CheckTarget | undefined,
  consumedTarget: Set<string>
): ExpandedCheck[] {
  const check = config.checks[id];
  if (!check) throw new ConfigError(`unknown check_id "${id}"`);
  if (stack.includes(id)) throw new ConfigError(`check "${[...stack, id].join(" -> ")}" forms a cycle`);

  if (check.includes) {
    return check.includes.flatMap((included) => visit(config, included, [...stack, id], target, consumedTarget));
  }

  const command = check.command as string;
  if (check.args_policy === "none") return [{ id, command }];

  const file = target?.target_file;
  if (file === undefined) throw new ConfigError(`check "${id}" needs a target_file`);
  if (!SAFE_ARGUMENT.test(file)) throw new ConfigError(`target_file "${file}" is not a plain relative path`);
  if (!matchesAny(file, target?.allowed_files ?? [], { dot: true })) {
    throw new ConfigError(`target_file "${file}" is outside allowed_files`);
  }
  consumedTarget.add(id);
  return [{ id, command: `${command} ${file}` }];
}

/**
 * Expands a check id into the commands to run, in order. Throws `ConfigError` for an unknown id,
 * an include cycle, a `target_file` that is missing, unsafe or outside `allowed_files`, or a
 * `target_file` supplied for a check that does not take one.
 */
export function expandCheck(config: AgentFrameworkConfig, checkId: string, target?: CheckTarget): ExpandedCheck[] {
  const consumed = new Set<string>();
  const expanded = visit(config, checkId, [], target, consumed);
  if (target?.target_file !== undefined && consumed.size === 0) {
    throw new ConfigError(`check "${checkId}" does not accept a target_file (args_policy is "none")`);
  }
  return expanded;
}

/** Check ids that must run for a task in `mode` even if no acceptance criterion names them. */
export function requiredCheckIds(config: AgentFrameworkConfig, mode: ModeId): string[] {
  return Object.entries(config.checks)
    .filter(([, check]) => check.required_in_modes.includes(mode))
    .map(([id]) => id);
}

// ---------------------------------------------------------------------------
// Who is acting. Roles come from the config, never from the packet.
// ---------------------------------------------------------------------------

export const isHuman = (actor: string): boolean => actor === "human" || actor.startsWith("human:");

const holdsRole = (roleValue: string, actor: string): boolean =>
  roleValue === actor || (roleValue === "human" && isHuman(actor));

/** Transition-table roles an actor holds in this repo. An unknown agent holds none. */
export function actorRoles(config: AgentFrameworkConfig, actor: string): ActorRole[] {
  const roles: ActorRole[] = [];
  if (holdsRole(config.roles.orchestrator, actor)) roles.push("orchestrator");
  if (holdsRole(config.roles.builder, actor)) roles.push("builder");
  if (holdsRole(config.roles.reviewer, actor)) roles.push("reviewer");
  if (isHuman(actor)) roles.push("human");
  return roles;
}

/** Only the releaser (or a human) may push protected branches, tag, merge or publish. */
export const canRelease = (config: AgentFrameworkConfig, actor: string): boolean =>
  isHuman(actor) || config.roles.releaser === actor;

/** A restricted actor is one that holds no authority beyond building. This is the default for an unidentified actor. */
export const isRestrictedActor = (config: AgentFrameworkConfig, actor: string | undefined): boolean =>
  actor === undefined || actor === "" || (!canRelease(config, actor) && !actorRoles(config, actor).some((r) => r !== "builder"));
