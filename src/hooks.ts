import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  getFileOwnership,
  readSyncManifest,
  setFileOwnership,
  writeSyncManifest,
  type FileOwnership,
} from "./docs/manifest.js";
import { DocsConfigError } from "./docs/errors.js";
import { matchesGlob } from "./glob.js";
import { git, gitOrNull } from "./scope.js";
import type { EnforcementConfig } from "./schemas.js";

// ---------------------------------------------------------------------------------------------
// The guard script. ONE file, installed for Claude Code (PreToolUse) and for git hooks, with the
// exact tested `matchesGlob` source embedded so the hooks and `validate` cannot drift apart.
// It has no dependencies and fails closed: any error denies.
// ---------------------------------------------------------------------------------------------

const GUARD_BODY = String.raw`
const PROTECTED_ALWAYS = [".git/**", ".agents/a2a/tasks/**", ".agents/a2a/waivers.jsonl", "agent-framework.config.json", ".claude/**", ".githooks/**"];
const HELP = "Claim a task first: npx @epicscrum/agent-framework claim --quick <files...>  (set AGENT_FRAMEWORK_ACTOR to your agent id, or human:<id> if you are the owner).";

function fail(message) {
  process.stderr.write("[agent-framework] " + message + "\n");
  process.exit(2);
}

function sh(args, cwd) {
  const result = spawnSync("git", args, { cwd: cwd, encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

function loadConfig(root) {
  const path = join(root, "agent-framework.config.json");
  if (!existsSync(path)) fail("agent-framework.config.json is missing, so the guard cannot tell who may do what (failing closed).");
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    fail("agent-framework.config.json is not valid JSON (failing closed): " + error.message);
  }
  if (!config || !config.roles || !Array.isArray(config.protected_branches)) {
    fail("agent-framework.config.json is not a v2 config (failing closed).");
  }
  return config;
}

function isHuman(actor) {
  return actor === "human" || actor.indexOf("human:") === 0;
}

function isRestricted(config, actor) {
  if (!actor) return true;
  const roles = config.roles;
  const holds = function (value) { return value === actor || (value === "human" && isHuman(actor)); };
  const privileged = isHuman(actor) || roles.releaser === actor || holds(roles.orchestrator) || holds(roles.reviewer);
  return !privileged;
}

function commonDir(root) {
  const out = sh(["rev-parse", "--git-common-dir"], root);
  if (out === null) fail("not a git repository (failing closed).");
  return resolve(root, out.trim());
}

function activePackets(root, actor) {
  const dir = join(commonDir(root), "agent-claims");
  const found = [];
  if (!existsSync(dir)) return found;
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    let claim;
    try {
      claim = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      fail("claim file " + name + " is unreadable (failing closed).");
    }
    if (claim.state !== "WORKING") continue;
    if (claim.lease_expires_at && new Date(claim.lease_expires_at).getTime() <= now) continue;
    if (actor && claim.claimed_by !== actor) continue;
    const packetPath = join(root, ".agents", "a2a", "tasks", claim.task_id + ".json");
    if (!existsSync(packetPath)) continue;
    try {
      found.push({ id: claim.task_id, packet: JSON.parse(readFileSync(packetPath, "utf8")) });
    } catch (error) {
      fail("packet for " + claim.task_id + " is unreadable (failing closed).");
    }
  }
  return found;
}

function auditHandoffPaths(root, actor) {
  const dir = join(commonDir(root), "agent-claims");
  const paths = [];
  if (!actor || !existsSync(dir)) return paths;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    let claim;
    try {
      claim = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      continue;
    }
    if (claim.state === "READY_FOR_AUDIT" && claim.claimed_by === actor) paths.push(".agents/a2a/artifacts/" + claim.task_id + "/handoff.json");
  }
  return paths;
}

function allowedBy(rel, packets) {
  for (const entry of packets) {
    if (matchesGlob(rel, ".agents/a2a/artifacts/" + entry.id + "/**", { dot: true })) return entry.id;
    const forbidden = (entry.packet.forbidden_touches || []).some(function (glob) {
      return matchesGlob(rel, glob, { dot: true, ignoreCase: true });
    });
    if (forbidden) continue;
    if ((entry.packet.allowed_files || []).some(function (glob) { return matchesGlob(rel, glob); })) return entry.id;
  }
  return null;
}

function alwaysProtected(rel) {
  return PROTECTED_ALWAYS.some(function (glob) { return matchesGlob(rel, glob, { dot: true, ignoreCase: true }); });
}

function guardEdit(root, config, actor, rawPath) {
  const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const rel = relative(root, absolute).split("\\").join("/");
  if (rel === "" || rel === ".." || rel.indexOf("../") === 0 || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return;
  if (!isRestricted(config, actor)) return;
  if (alwaysProtected(rel)) fail(rel + " is protected: only the orchestrator or a human may change it.");
  const packets = activePackets(root, actor);
  if (packets.length === 0) fail("no live claim, so " + rel + " was not changed. " + HELP);
  if (allowedBy(rel, packets) === null) {
    fail(rel + " is outside allowed_files for your claimed task(s): " + packets.map(function (p) { return p.id; }).join(", "));
  }
}

function guardBash(root, config, actor, command) {
  if (!isRestricted(config, actor)) return;
  const protectedBranches = config.protected_branches;
  const segments = command.split(/&&|\|\||;|\||\n/);
  for (let segment of segments) {
    segment = segment.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").replace(/^(?:sudo|command|exec)\s+/, "");
    if (!segment) continue;
    const deny = function (what) {
      fail(what + " is reserved for the releaser or a human. Command: " + segment.slice(0, 120));
    };
    if (/--no-verify\b/.test(segment)) deny("Bypassing git hooks (--no-verify)");
    if (/core\.hooksPath/i.test(segment)) deny("Changing core.hooksPath");
    if (/^gh\s+pr\s+merge\b/.test(segment)) deny("Merging a pull request");
    if (/^gh\s+release\b/.test(segment)) deny("Creating a release");
    if (/^(?:npm|pnpm|yarn)\s+publish\b/.test(segment)) deny("Publishing a package");
    if (/^git\s+(?:-[Cc]\s+\S+\s+)*tag\b/.test(segment) && !/\s(?:-l|--list)\b/.test(segment)) deny("Creating a tag");
    const push = /^git\s+(?:-[Cc]\s+\S+\s+)*push\b(.*)$/.exec(segment);
    if (push) {
      const args = push[1].trim().split(/\s+/).filter(Boolean);
      if (args.some(function (a) { return a === "--tags" || a === "--follow-tags" || a === "--mirror" || a === "--all"; })) {
        deny("Pushing tags or every branch");
      }
      const positional = args.filter(function (a) { return a.indexOf("-") !== 0; });
      const current = (sh(["rev-parse", "--abbrev-ref", "HEAD"], root) || "").trim();
      const refspecs = positional.slice(1);
      if (refspecs.length === 0 && protectedBranches.indexOf(current) >= 0) deny("Pushing protected branch " + current);
      for (const spec of refspecs) {
        if (spec === "tag" || spec.indexOf("refs/tags/") === 0) deny("Pushing a tag");
        let target = spec.indexOf(":") >= 0 ? spec.slice(spec.lastIndexOf(":") + 1) : spec;
        target = target.replace(/^\+/, "").replace(/^refs\/heads\//, "");
        if (target === "HEAD") target = current;
        if (protectedBranches.indexOf(target) >= 0) deny("Pushing to protected branch " + target);
      }
    }
  }
}

function gitHook(root, config, actor, name, stdinText) {
  if (!isRestricted(config, actor)) return;
  const branch = (sh(["rev-parse", "--abbrev-ref", "HEAD"], root) || "").trim();
  if (name === "pre-commit") {
    if (config.protected_branches.indexOf(branch) >= 0) fail("committing directly on protected branch " + branch + " is not allowed. Work on a feature branch.");
    const out = sh(["diff", "--cached", "--name-only", "-z", "--no-renames"], root);
    if (out === null) fail("could not read the staged files (failing closed).");
    // After the handoff command the claim is READY_FOR_AUDIT, but the builder still has to commit that one file.
    const handoffs = auditHandoffPaths(root, actor);
    const files = out.split("\0").filter(Boolean).filter(function (file) { return handoffs.indexOf(file) < 0; });
    if (files.length === 0) return;
    const packets = activePackets(root, actor);
    if (packets.length === 0) fail("no live claim for these staged changes. " + HELP);
    // A builder's own solo packet may be committed once, when it is first added. Changing one that is already committed is tampering.
    const ownNewPacket = function (file) {
      return packets.some(function (entry) {
        return entry.packet.mode === "solo" && file === ".agents/a2a/tasks/" + entry.id + ".json" && sh(["cat-file", "-e", "HEAD:" + file], root) === null;
      });
    };
    const bad = files.filter(function (file) { return !ownNewPacket(file) && (alwaysProtected(file) || allowedBy(file, packets) === null); });
    if (bad.length > 0) fail("staged files are outside your claimed task: " + bad.join(", "));
    return;
  }
  if (name === "pre-push") {
    for (const line of stdinText.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const remoteRef = parts[2];
      if (remoteRef.indexOf("refs/tags/") === 0) fail("pushing tags is reserved for the releaser or a human (" + remoteRef + ").");
      if (remoteRef.indexOf("refs/heads/") === 0 && config.protected_branches.indexOf(remoteRef.slice(11)) >= 0) {
        fail("pushing to protected branch " + remoteRef.slice(11) + " is reserved for the releaser or a human. Open a pull request.");
      }
    }
  }
}

function main() {
  const actor = process.env.AGENT_FRAMEWORK_ACTOR || "";
  const argv = process.argv.slice(2);
  const gitIndex = argv.indexOf("--git");
  if (gitIndex >= 0) {
    const root = (sh(["rev-parse", "--show-toplevel"], process.cwd()) || process.cwd()).trim();
    const config = loadConfig(root);
    const name = argv[gitIndex + 1];
    let stdinText = "";
    if (name === "pre-push") {
      try { stdinText = readFileSync(0, "utf8"); } catch (error) { fail("could not read the push list (failing closed)."); }
    }
    gitHook(root, config, actor, name, stdinText);
    return;
  }
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch (error) {
    fail("could not read the hook input (failing closed): " + error.message);
  }
  const root = resolve(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  const config = loadConfig(root);
  const tool = input.tool_name;
  const args = input.tool_input || {};
  if (tool === "Bash" || tool === "PowerShell") {
    guardBash(root, config, actor, String(args.command || ""));
  } else if (tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const target = args.file_path || args.notebook_path;
    if (!target) fail("no file path in the tool input (failing closed).");
    guardEdit(root, config, actor, String(target));
  }
}

try {
  main();
} catch (error) {
  fail("guard error (failing closed): " + (error && error.message ? error.message : String(error)));
}
`;

/** Full text of the guard script. Contains the exact `matchesGlob` source. */
export function guardScriptSource(): string {
  return [
    "#!/usr/bin/env node",
    "// Managed by @epicscrum/agent-framework. Do not edit: run `agent-framework sync` to refresh.",
    'import { existsSync, readFileSync, readdirSync } from "node:fs";',
    'import { isAbsolute, join, relative, resolve } from "node:path";',
    'import { spawnSync } from "node:child_process";',
    "",
    matchesGlob.toString(),
    GUARD_BODY,
  ].join("\n");
}

const WRAPPER = (name: string): string =>
  `#!/bin/sh\n# Managed by @epicscrum/agent-framework. Do not edit.\nexec node "$(dirname "$0")/af-guard.mjs" --git ${name} "$@"\n`;

export const HOOK_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell";
export const CLAUDE_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/claim-guard.mjs"';
export const GATEGUARD_ENV = { GATEGUARD_BASH_ROUTINE_DISABLED: "1", GATEGUARD_EXEMPT_GLOBS: ".agents/**" } as const;

const CLAUDE_GUARD = ".claude/hooks/claim-guard.mjs";
const SETTINGS = ".claude/settings.json";
const SETTINGS_HOOK_KEY = `${SETTINGS}#hook`;
const SETTINGS_ENV_KEY = `${SETTINGS}#env`;
const GIT_CONFIG_KEY = "git-config#core.hooksPath";
const HOOKS_PATH = ".githooks";

interface DesiredFile {
  readonly text: string;
  readonly executable: boolean;
}

export function desiredFiles(enforcement: EnforcementConfig | undefined): Record<string, DesiredFile> {
  const files: Record<string, DesiredFile> = {};
  if (enforcement?.claude_hook) files[CLAUDE_GUARD] = { text: guardScriptSource(), executable: false };
  if (enforcement?.git_hooks) {
    files[`${HOOKS_PATH}/af-guard.mjs`] = { text: guardScriptSource(), executable: false };
    files[`${HOOKS_PATH}/pre-commit`] = { text: WRAPPER("pre-commit"), executable: true };
    files[`${HOOKS_PATH}/pre-push`] = { text: WRAPPER("pre-push"), executable: true };
  }
  return files;
}

/** Managed paths we may touch, whether or not they are currently wanted. Anything else is never ours. */
const MANAGED_FILES = [CLAUDE_GUARD, `${HOOKS_PATH}/af-guard.mjs`, `${HOOKS_PATH}/pre-commit`, `${HOOKS_PATH}/pre-push`];

/** Hash that ignores line-ending conversion, so a CRLF checkout of our own file still counts as ours. */
export const sha256Text = (text: string): string => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");

const readTextOrNull = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

export type HookActionKind = "create" | "update" | "unchanged" | "remove" | "conflict";

export interface HookAction {
  readonly target: string;
  readonly kind: HookActionKind;
  readonly detail?: string;
}

export interface HooksPlan {
  readonly actions: readonly HookAction[];
  readonly warnings: readonly string[];
  readonly hints: readonly string[];
  /** Everything to write, computed up front so a malformed settings file aborts before any write. */
  readonly writes: readonly { readonly path: string; readonly text: string; readonly executable: boolean }[];
  readonly removes: readonly string[];
  readonly gitConfig: "set" | "unset" | null;
  readonly nextOwnership: FileOwnership;
  readonly changed: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonical = (value: unknown): string => JSON.stringify(value);

function claudeEntry(): Record<string, unknown> {
  return { matcher: HOOK_MATCHER, hooks: [{ type: "command", command: CLAUDE_HOOK_COMMAND }] };
}

const isOurEntry = (entry: unknown): boolean =>
  isObject(entry) &&
  Array.isArray(entry.hooks) &&
  entry.hooks.some((hook) => isObject(hook) && typeof hook.command === "string" && hook.command.includes("claim-guard.mjs"));

export interface HooksOptions {
  readonly cwd: string;
  readonly enforcement: EnforcementConfig | undefined;
  readonly force?: boolean;
}

/** Computes what `provisionHooks` would do. Reads files but writes nothing; throws on a malformed settings file. */
export function planHooks(options: HooksOptions): HooksPlan {
  const { cwd, enforcement, force = false } = options;
  const manifest = readSyncManifest(cwd);
  const previous = getFileOwnership(manifest);
  const next: Record<string, string> = { ...previous };
  const actions: HookAction[] = [];
  const warnings: string[] = [];
  const hints: string[] = [];
  const writes: { path: string; text: string; executable: boolean }[] = [];
  const removes: string[] = [];
  const desired = desiredFiles(enforcement);

  for (const path of MANAGED_FILES) {
    const want = desired[path];
    const existing = readTextOrNull(resolve(cwd, path));
    const owned = previous[path];
    if (want) {
      const wantHash = sha256Text(want.text);
      if (existing === null) {
        actions.push({ target: path, kind: "create" });
        writes.push({ path, text: want.text, executable: want.executable });
        next[path] = wantHash;
      } else if (sha256Text(existing) === wantHash) {
        actions.push({ target: path, kind: "unchanged" });
        next[path] = wantHash;
      } else if (force || (owned !== undefined && sha256Text(existing) === owned)) {
        actions.push({ target: path, kind: "update" });
        writes.push({ path, text: want.text, executable: want.executable });
        next[path] = wantHash;
      } else {
        actions.push({ target: path, kind: "conflict", detail: "exists and was not written by agent-framework (or was edited); use --force to overwrite" });
        warnings.push(`${path}: exists and was not written by agent-framework (or was edited); left unchanged (use --force to overwrite)`);
      }
    } else if (owned !== undefined) {
      if (existing === null) {
        delete next[path];
      } else if (force || sha256Text(existing) === owned) {
        actions.push({ target: path, kind: "remove" });
        removes.push(path);
        delete next[path];
      } else {
        actions.push({ target: path, kind: "conflict", detail: "edited since agent-framework wrote it; left in place" });
        warnings.push(`${path}: edited since agent-framework wrote it; left in place (use --force to remove)`);
      }
    }
  }

  // .claude/settings.json: merge our hook entry and (opt-in) GateGuard env without touching anything else.
  const settingsPath = resolve(cwd, SETTINGS);
  const settingsText = readTextOrNull(settingsPath);
  const wantHook = enforcement?.claude_hook === true;
  const wantGate = enforcement?.gateguard_compat === true;
  if (settingsText !== null || wantHook || wantGate || previous[SETTINGS_HOOK_KEY] !== undefined || previous[SETTINGS_ENV_KEY] !== undefined) {
    let settings: Record<string, unknown> = {};
    if (settingsText !== null && settingsText.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(settingsText.replace(/^\uFEFF/, ""));
      } catch (error) {
        throw new DocsConfigError(SETTINGS, `is not valid JSON (${(error as Error).message}); fix it before installing hooks`);
      }
      if (!isObject(parsed)) throw new DocsConfigError(SETTINGS, "must contain a JSON object");
      settings = parsed;
    }
    const hooksSection = settings.hooks;
    if (hooksSection !== undefined && !isObject(hooksSection)) throw new DocsConfigError(SETTINGS, '"hooks" must be an object');
    const preToolUse = (hooksSection as Record<string, unknown> | undefined)?.PreToolUse;
    if (preToolUse !== undefined && !Array.isArray(preToolUse)) throw new DocsConfigError(SETTINGS, '"hooks.PreToolUse" must be an array');
    let entries: unknown[] = Array.isArray(preToolUse) ? [...preToolUse] : [];
    const index = entries.findIndex(isOurEntry);
    const wantEntryHash = sha256Text(canonical(claudeEntry()));
    let settingsChanged = false;

    if (wantHook) {
      if (index < 0) {
        entries.push(claudeEntry());
        settingsChanged = true;
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "create" });
        next[SETTINGS_HOOK_KEY] = wantEntryHash;
      } else if (sha256Text(canonical(entries[index])) === wantEntryHash) {
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "unchanged" });
        next[SETTINGS_HOOK_KEY] = wantEntryHash;
      } else if (force || previous[SETTINGS_HOOK_KEY] === sha256Text(canonical(entries[index]))) {
        entries[index] = claudeEntry();
        settingsChanged = true;
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "update" });
        next[SETTINGS_HOOK_KEY] = wantEntryHash;
      } else {
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "conflict", detail: "a claim-guard entry exists that was edited" });
        warnings.push(`${SETTINGS}: a claim-guard hook entry exists that was edited; left unchanged (use --force to overwrite)`);
      }
    } else if (index >= 0 && previous[SETTINGS_HOOK_KEY] !== undefined) {
      if (force || previous[SETTINGS_HOOK_KEY] === sha256Text(canonical(entries[index]))) {
        entries = entries.filter((_, i) => i !== index);
        settingsChanged = true;
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "remove" });
        delete next[SETTINGS_HOOK_KEY];
      } else {
        actions.push({ target: SETTINGS_HOOK_KEY, kind: "conflict", detail: "edited since agent-framework wrote it" });
        warnings.push(`${SETTINGS}: the claim-guard hook entry was edited; left in place (use --force to remove)`);
      }
    }

    const env = isObject(settings.env) ? { ...settings.env } : {};
    const ourEnvHash = sha256Text(canonical(GATEGUARD_ENV));
    let envChanged = false;
    if (wantGate) {
      const clash = Object.entries(GATEGUARD_ENV).filter(([key, value]) => env[key] !== undefined && env[key] !== value);
      if (clash.length > 0 && !force) {
        actions.push({ target: SETTINGS_ENV_KEY, kind: "conflict", detail: `${clash.map(([k]) => k).join(", ")} already set to a different value` });
        warnings.push(`${SETTINGS}: ${clash.map(([k]) => k).join(", ")} already set to a different value; left unchanged`);
      } else {
        const missing = Object.entries(GATEGUARD_ENV).filter(([key, value]) => env[key] !== value);
        for (const [key, value] of Object.entries(GATEGUARD_ENV)) env[key] = value;
        envChanged = missing.length > 0;
        actions.push({ target: SETTINGS_ENV_KEY, kind: envChanged ? "create" : "unchanged" });
        next[SETTINGS_ENV_KEY] = ourEnvHash;
      }
    } else if (previous[SETTINGS_ENV_KEY] !== undefined) {
      for (const [key, value] of Object.entries(GATEGUARD_ENV)) {
        if (env[key] === value) {
          delete env[key];
          envChanged = true;
        }
      }
      actions.push({ target: SETTINGS_ENV_KEY, kind: "remove" });
      delete next[SETTINGS_ENV_KEY];
    }

    if (settingsChanged || envChanged) {
      const nextSettings: Record<string, unknown> = { ...settings };
      const nextHooks: Record<string, unknown> = isObject(settings.hooks) ? { ...settings.hooks } : {};
      if (entries.length > 0) nextHooks.PreToolUse = entries;
      else delete nextHooks.PreToolUse;
      if (Object.keys(nextHooks).length > 0) nextSettings.hooks = nextHooks;
      else delete nextSettings.hooks;
      if (Object.keys(env).length > 0) nextSettings.env = env;
      else delete nextSettings.env;
      const text = `${JSON.stringify(nextSettings, null, 2)}\n`;
      if (Object.keys(nextSettings).length === 0 && settingsText === null) {
        // Nothing to write and nothing existed.
      } else {
        writes.push({ path: SETTINGS, text, executable: false });
      }
    }
  }

  // git config core.hooksPath
  let gitConfig: "set" | "unset" | null = null;
  const currentPath = gitOrNull(cwd, ["config", "--local", "--get", "core.hooksPath"])?.trim() ?? null;
  const gitReady = gitOrNull(cwd, ["rev-parse", "--git-dir"]) !== null;
  if (enforcement?.git_hooks) {
    if (!gitReady) {
      warnings.push("not a git repository, so core.hooksPath was not set. Run `git init`, then `agent-framework sync`.");
    } else if (currentPath === HOOKS_PATH) {
      actions.push({ target: GIT_CONFIG_KEY, kind: "unchanged" });
      next[GIT_CONFIG_KEY] = sha256Text(HOOKS_PATH);
    } else if (currentPath === null || force) {
      actions.push({ target: GIT_CONFIG_KEY, kind: currentPath === null ? "create" : "update" });
      gitConfig = "set";
      next[GIT_CONFIG_KEY] = sha256Text(HOOKS_PATH);
    } else {
      actions.push({ target: GIT_CONFIG_KEY, kind: "conflict", detail: `core.hooksPath is already "${currentPath}"` });
      warnings.push(`core.hooksPath is already "${currentPath}" (another hook manager?); left unchanged, so git hooks are NOT active. Use --force to replace it.`);
    }
  } else if (previous[GIT_CONFIG_KEY] !== undefined) {
    if (gitReady && currentPath === HOOKS_PATH) {
      actions.push({ target: GIT_CONFIG_KEY, kind: "remove" });
      gitConfig = "unset";
    }
    delete next[GIT_CONFIG_KEY];
  }

  if (enforcement?.claude_hook) {
    hints.push("Claude Code asks you to trust project hooks once. Open the project and approve them before an unattended run.");
    hints.push("Set AGENT_FRAMEWORK_ACTOR to your agent id (or human:<id> for an owner). An unset actor is treated as a restricted builder.");
  }
  if (enforcement?.git_hooks) {
    hints.push("Git hooks are advisory (git commit --no-verify skips them). The required CI check `validate --ci` and server-side rulesets are the binding controls.");
  }

  const changed = writes.length > 0 || removes.length > 0 || gitConfig !== null || JSON.stringify(next) !== JSON.stringify(previous);
  return { actions, warnings, hints, writes, removes, gitConfig, nextOwnership: next, changed };
}

export interface HooksReport {
  readonly written: readonly string[];
  readonly removed: readonly string[];
  readonly warnings: readonly string[];
  readonly hints: readonly string[];
  readonly actions: readonly HookAction[];
}

/** Plans everything, then writes. A malformed settings file throws before any file is touched. */
export function provisionHooks(options: HooksOptions): HooksReport {
  const plan = planHooks(options);
  const { cwd } = options;
  const written: string[] = [];
  for (const write of plan.writes) {
    const full = resolve(cwd, write.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, write.text, "utf8");
    if (write.executable) chmodSync(full, 0o755);
    written.push(write.path);
  }
  for (const path of plan.removes) rmSync(resolve(cwd, path), { force: true });
  if (plan.gitConfig === "set") git(cwd, ["config", "--local", "core.hooksPath", HOOKS_PATH]);
  if (plan.gitConfig === "unset") git(cwd, ["config", "--local", "--unset", "core.hooksPath"]);
  writeSyncManifest(cwd, setFileOwnership(readSyncManifest(cwd), plan.nextOwnership));
  return { written, removed: plan.removes, warnings: plan.warnings, hints: plan.hints, actions: plan.actions };
}
