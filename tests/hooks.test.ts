import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimPath, claimTask, transitionClaim } from "../src/claims";
import { defaultConfig, serializeConfig } from "../src/config";
import { getFileOwnership } from "../src/docs/manifest";
import { readSyncManifest } from "../src/docs/manifest";
import { matchesGlob } from "../src/glob";
import { GATEGUARD_ENV, guardScriptSource, planHooks, provisionHooks, sha256Text } from "../src/hooks";
import type { EnforcementConfig, TaskPacket } from "../src/schemas";
import { writePacket } from "../src/tasks";
import { createGitFixture, type GitFixture } from "./helpers/git-fixture";

const config = defaultConfig("dual-agent-loop"); // builder claude-code; orchestrator+reviewer antigravity
const BOTH: EnforcementConfig = { claude_hook: true, git_hooks: true, gateguard_compat: false };

const fixtures: GitFixture[] = [];
let fixture: GitFixture | undefined;
afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
  fixture = undefined;
});
const track = (f: GitFixture): GitFixture => {
  fixtures.push(f);
  return f;
};

const packetFor = (f: GitFixture, over: Partial<TaskPacket> = {}): TaskPacket => ({
  schema_version: "2.0",
  task_id: "T1",
  mode: "solo",
  base_branch: "main",
  base_sha: f.baseSha,
  allowed_files: ["src/**"],
  forbidden_touches: ["src/secret/**"],
  acceptance_criteria: [{ id: "AC1", description: "gate", check_id: "gate:default" }],
  ...over,
});

/** A repo with config + installed guard + (optionally) a live claim by claude-code on a feature branch. */
function setup(options: { claim?: boolean; branch?: string; over?: Partial<TaskPacket> } = {}): GitFixture {
  const f = (fixture = track(createGitFixture()));
  f.write("agent-framework.config.json", serializeConfig(config));
  f.commit("config");
  const branch = options.branch ?? "feature/x";
  if (branch !== "main") f.git("switch", "-q", "-c", branch);
  provisionHooks({ cwd: f.dir, enforcement: BOTH });
  if (options.claim !== false) {
    writePacket(f.dir, packetFor(f, options.over));
    claimTask({ cwd: f.dir, config, packet: { task_id: "T1", mode: "solo" }, actor: "claude-code", packetCommitted: false });
  }
  return f;
}

function runGuard(
  f: GitFixture,
  input: string | null,
  options: { actor?: string | null; args?: string[]; stdin?: string } = {}
): { code: number | null; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: f.dir };
  delete env.AGENT_FRAMEWORK_ACTOR;
  if (options.actor !== null) env.AGENT_FRAMEWORK_ACTOR = options.actor ?? "claude-code";
  const result = spawnSync("node", [join(f.dir, ".claude", "hooks", "claim-guard.mjs"), ...(options.args ?? [])], {
    cwd: f.dir,
    env,
    input: options.stdin ?? input ?? "",
    encoding: "utf8",
  });
  return { code: result.status, stderr: result.stderr };
}

const tool = (tool_name: string, tool_input: Record<string, unknown>): string => JSON.stringify({ tool_name, tool_input, cwd: "" });
const edit = (f: GitFixture, rel: string): string => tool("Edit", { file_path: join(f.dir, rel) });
const bash = (command: string, name = "Bash"): string => tool(name, { command });

describe("guard script source", () => {
  it("embeds the exact tested matchesGlob and has no module imports beyond node builtins", () => {
    const source = guardScriptSource();
    expect(source).toContain(matchesGlob.toString());
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["node:child_process", "node:fs", "node:path"]);
  });
});

describe("claude edit guard", () => {
  it("denies an edit with no live claim and says how to claim", () => {
    const f = setup({ claim: false });
    const result = runGuard(f, edit(f, "src/a.ts"));
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/no live claim/);
    expect(result.stderr).toMatch(/claim --quick/);
  });

  it("allows an in-scope edit and denies out-of-scope and forbidden ones", () => {
    const f = setup();
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(0);
    expect(runGuard(f, edit(f, "docs/x.md")).code).toBe(2);
    const forbidden = runGuard(f, edit(f, "src/secret/key.ts"));
    expect(forbidden.code).toBe(2);
    expect(forbidden.stderr).toMatch(/outside allowed_files/);
  });

  it("covers Write, MultiEdit and NotebookEdit and relative paths", () => {
    const f = setup();
    expect(runGuard(f, tool("Write", { file_path: "src/new.ts" })).code).toBe(0);
    expect(runGuard(f, tool("Write", { file_path: "docs/new.md" })).code).toBe(2);
    expect(runGuard(f, tool("MultiEdit", { file_path: join(f.dir, "docs/a.md") })).code).toBe(2);
    expect(runGuard(f, tool("NotebookEdit", { notebook_path: join(f.dir, "docs/a.ipynb") })).code).toBe(2);
  });

  it("always protects the config, packets, waivers, hooks and .git from a restricted actor, even with allowed_files: **", () => {
    const f = setup({ over: { allowed_files: ["**", ".*/**", ".agents/**", ".claude/**", ".githooks/**"] } });
    for (const rel of [
      "agent-framework.config.json",
      ".agents/a2a/tasks/T1.json",
      ".agents/a2a/waivers.jsonl",
      ".claude/settings.json",
      ".claude/hooks/claim-guard.mjs",
      ".githooks/pre-commit",
      ".git/config",
      "AGENT-FRAMEWORK.CONFIG.JSON",
    ]) {
      expect(runGuard(f, edit(f, rel)).code, rel).toBe(2);
    }
  });

  it("lets the task write its own handoff artifacts", () => {
    const f = setup();
    expect(runGuard(f, edit(f, ".agents/a2a/artifacts/T1/handoff.json")).code).toBe(0);
    expect(runGuard(f, edit(f, ".agents/a2a/artifacts/OTHER/handoff.json")).code).toBe(2);
  });

  it("ignores paths outside the project", () => {
    const f = setup({ claim: false });
    expect(runGuard(f, tool("Write", { file_path: join(f.dir, "..", "elsewhere.txt") })).code).toBe(0);
  });

  it("does not restrict the orchestrator, reviewer or a human", () => {
    const f = setup({ claim: false });
    for (const actor of ["antigravity", "human:owner", "human"]) {
      expect(runGuard(f, edit(f, "docs/x.md"), { actor }).code, actor).toBe(0);
    }
  });

  it("treats an unidentified or unknown actor as restricted", () => {
    const f = setup();
    expect(runGuard(f, edit(f, "src/a.ts"), { actor: null }).code).toBe(0); // no actor: any live claim counts
    expect(runGuard(f, edit(f, "src/a.ts"), { actor: "stranger" }).code).toBe(2); // not the claim holder
    expect(runGuard(f, edit(f, "docs/x.md"), { actor: null }).code).toBe(2);
  });

  it("denies when the lease has expired", () => {
    const f = (fixture = track(createGitFixture()));
    f.write("agent-framework.config.json", serializeConfig(config));
    f.commit("config");
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    writePacket(f.dir, packetFor(f));
    claimTask({ cwd: f.dir, config, packet: { task_id: "T1", mode: "solo" }, actor: "claude-code", packetCommitted: false, now: new Date("2020-01-01T00:00:00Z") });
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(2);
  });
});

describe("claude bash guard", () => {
  const DENIED = [
    "git push origin main",
    "git push origin develop",
    "git push -f origin staging",
    "git push origin +main",
    "git push origin HEAD:main",
    "git push origin refs/heads/main",
    "git push origin feature/x:main",
    "git push --tags",
    "git push --follow-tags origin feature/x",
    "git push --mirror",
    "git push origin tag v1.0.0",
    "git push origin refs/tags/v1.0.0",
    "git -C . push origin main",
    "FOO=1 git push origin main",
    "echo ok && git push origin staging",
    "git status; git push origin main",
    "cd x | git push origin main",
    "gh pr merge 12 --squash",
    "gh release create v2.0.0",
    "npm publish",
    "pnpm publish --access public",
    "git tag v1.0.0",
    "git -C . tag -a v1 -m x",
    "git commit --no-verify -m x",
    "git push --no-verify",
    "git config core.hooksPath /tmp/none",
    "git -c core.hooksPath=/dev/null commit -m x",
  ];
  const ALLOWED = [
    "git status",
    "git push -u origin feature/x",
    "git push origin HEAD", // on feature/x
    "git push origin feature/x:feature/x",
    "git push",
    "git tag -l",
    "git tag --list 'v*'",
    "npm test",
    "npm run build",
    "echo \"git push origin main\" > /dev/null && false || true", // quoted text still splits; see below
  ];

  it("denies every authority command for a restricted builder", () => {
    const f = setup();
    for (const command of DENIED) expect(runGuard(f, bash(command)).code, command).toBe(2);
  });

  it("denies a bare `git push` while on a protected branch, and `HEAD` resolves to the branch", () => {
    const f = setup({ branch: "main" });
    expect(runGuard(f, bash("git push")).code).toBe(2);
    expect(runGuard(f, bash("git push origin HEAD")).code).toBe(2);
  });

  it("allows ordinary and feature-branch commands", () => {
    const f = setup();
    for (const command of ALLOWED.slice(0, -1)) expect(runGuard(f, bash(command)).code, command).toBe(0);
  });

  it("applies the same rules to the PowerShell tool", () => {
    const f = setup();
    expect(runGuard(f, bash("git push origin main", "PowerShell")).code).toBe(2);
    expect(runGuard(f, bash("git status", "PowerShell")).code).toBe(0);
  });

  it("does not restrict the releaser or a human", () => {
    const f = setup();
    expect(runGuard(f, bash("git push origin main"), { actor: "human:owner" }).code).toBe(0);
    expect(runGuard(f, bash("npm publish"), { actor: "human:owner" }).code).toBe(0);
  });
});

describe("fail closed", () => {
  it("denies on unreadable input, a missing config or an invalid config", () => {
    const f = setup();
    expect(runGuard(f, "{not json").code).toBe(2);
    expect(runGuard(f, "").code).toBe(2);
    expect(runGuard(f, tool("Edit", {})).code).toBe(2); // no path

    writeFileSync(join(f.dir, "agent-framework.config.json"), "{nope", "utf8");
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(2);
    writeFileSync(join(f.dir, "agent-framework.config.json"), JSON.stringify({ topology: "x" }), "utf8");
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(2);
    writeFileSync(join(f.dir, "agent-framework.config.json"), serializeConfig(config), "utf8");
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(0);
    f.git("rm", "-q", "-f", "agent-framework.config.json");
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(2);
  });

  it("denies on a corrupt claim or packet", () => {
    const f = setup();
    writeFileSync(claimPath(f.dir, "T1"), "{bad", "utf8");
    expect(runGuard(f, edit(f, "src/a.ts")).code).toBe(2);
  });

  it("does not let an unknown tool through as a write", () => {
    const f = setup({ claim: false });
    expect(runGuard(f, tool("Read", { file_path: join(f.dir, "src/a.ts") })).code).toBe(0);
  });
});

describe("git hook mode", () => {
  it("pre-commit allows in-scope staged files and denies out-of-scope ones", () => {
    const f = setup();
    f.write("src/a.ts");
    f.git("add", "src/a.ts");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).code).toBe(0);
    f.write("docs/x.md");
    f.git("add", "docs/x.md");
    const result = runGuard(f, null, { args: ["--git", "pre-commit"] });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("docs/x.md");
  });

  it("pre-commit denies without a claim, on a protected branch, and for protected files", () => {
    const f = setup({ claim: false });
    f.write("src/a.ts");
    f.git("add", "src/a.ts");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).stderr).toMatch(/no live claim/);

    const onMain = setup({ branch: "main" });
    onMain.write("src/a.ts");
    onMain.git("add", "src/a.ts");
    expect(runGuard(onMain, null, { args: ["--git", "pre-commit"] }).stderr).toMatch(/protected branch main/);
  });

  it("pre-commit lets a builder commit its own new solo packet once, but not change it afterwards", () => {
    const f = setup();
    f.write("src/a.ts");
    f.git("add", "src/a.ts", ".agents/a2a/tasks/T1.json");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).code).toBe(0);
    f.git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "work and packet");

    writePacket(f.dir, packetFor(f, { allowed_files: ["**"] }));
    f.git("add", ".agents/a2a/tasks/T1.json");
    const result = runGuard(f, null, { args: ["--git", "pre-commit"] });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("T1.json");
  });

  it("pre-commit lets a builder commit only its own handoff once the task is READY_FOR_AUDIT", () => {
    const f = setup();
    transitionClaim({ cwd: f.dir, config, taskId: "T1", to: "READY_FOR_AUDIT", actor: "claude-code", context: { handoff_current: true } });
    f.write(".agents/a2a/artifacts/T1/handoff.json", "{}\n");
    f.git("add", ".agents/a2a/artifacts/T1/handoff.json");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).code).toBe(0);

    f.write("src/more.ts");
    f.git("add", "src/more.ts");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).code).toBe(2);
  });

  it("pre-commit does not let a builder commit a non-solo packet", () => {
    const f = setup({ over: { mode: "dual-simple" } });
    f.git("add", ".agents/a2a/tasks/T1.json");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"] }).code).toBe(2);
  });

  it("pre-commit lets an orchestrator or human commit anything", () => {
    const f = setup({ claim: false });
    f.write("docs/x.md");
    f.git("add", "docs/x.md");
    expect(runGuard(f, null, { args: ["--git", "pre-commit"], actor: "human:owner" }).code).toBe(0);
  });

  it("pre-push denies protected branches and tags, allows feature branches", () => {
    const f = setup();
    const push = (ref: string, actor?: string) =>
      runGuard(f, null, { args: ["--git", "pre-push"], stdin: `refs/heads/x ${"a".repeat(40)} ${ref} ${"0".repeat(40)}\n`, actor });
    expect(push("refs/heads/main").code).toBe(2);
    expect(push("refs/heads/develop").code).toBe(2);
    expect(push("refs/tags/v2.0.0").code).toBe(2);
    expect(push("refs/heads/feature/x").code).toBe(0);
    expect(push("refs/heads/main", "human:owner").code).toBe(0);
  });

  it("wrappers exec the guard next to them, with the hook name", () => {
    const f = setup();
    expect(readFileSync(join(f.dir, ".githooks", "pre-commit"), "utf8")).toContain('exec node "$(dirname "$0")/af-guard.mjs" --git pre-commit');
    expect(readFileSync(join(f.dir, ".githooks", "pre-push"), "utf8")).toContain("--git pre-push");
  });
});

describe("provisionHooks", () => {
  const fresh = (): GitFixture => (fixture = track(createGitFixture()));

  it("installs the guard, settings entry, git hooks and core.hooksPath, and records ownership", () => {
    const f = fresh();
    const report = provisionHooks({ cwd: f.dir, enforcement: BOTH });
    expect(report.written.sort()).toEqual(
      [".claude/hooks/claim-guard.mjs", ".claude/settings.json", ".githooks/af-guard.mjs", ".githooks/pre-commit", ".githooks/pre-push"].sort()
    );
    const settings = JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8"));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('node "$CLAUDE_PROJECT_DIR/.claude/hooks/claim-guard.mjs"');
    expect(settings.env).toBeUndefined(); // GateGuard is opt-in
    expect(f.git("config", "--local", "--get", "core.hooksPath").trim()).toBe(".githooks");
    const owned = getFileOwnership(readSyncManifest(f.dir));
    expect(Object.keys(owned).sort()).toEqual(
      [
        ".claude/hooks/claim-guard.mjs",
        ".claude/settings.json#hook",
        ".githooks/af-guard.mjs",
        ".githooks/pre-commit",
        ".githooks/pre-push",
        "git-config#core.hooksPath",
      ].sort()
    );
  });

  it("is idempotent: a second run changes nothing", () => {
    const f = fresh();
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    const plan = planHooks({ cwd: f.dir, enforcement: BOTH });
    expect(plan.changed).toBe(false);
    expect(plan.writes).toEqual([]);
    expect(provisionHooks({ cwd: f.dir, enforcement: BOTH }).written).toEqual([]);
  });

  it("does not install anything for a repo that did not opt in", () => {
    const f = fresh();
    const report = provisionHooks({ cwd: f.dir, enforcement: undefined });
    expect(report.written).toEqual([]);
    expect(existsSync(join(f.dir, ".claude"))).toBe(false);
    expect(existsSync(join(f.dir, ".githooks"))).toBe(false);
  });

  it("treats a CRLF checkout of our own file as unmodified", () => {
    const f = fresh();
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    const path = join(f.dir, ".githooks", "pre-commit");
    writeFileSync(path, readFileSync(path, "utf8").replace(/\n/g, "\r\n"), "utf8");
    expect(sha256Text(readFileSync(path, "utf8"))).toBe(sha256Text(readFileSync(path, "utf8").replace(/\r\n/g, "\n")));
    expect(planHooks({ cwd: f.dir, enforcement: BOTH }).warnings).toEqual([]);
  });

  it("reports an edited managed file as a conflict, leaves it, and overwrites only with force", () => {
    const f = fresh();
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    const path = join(f.dir, ".githooks", "pre-commit");
    writeFileSync(path, "#!/bin/sh\necho mine\n", "utf8");
    const plan = planHooks({ cwd: f.dir, enforcement: BOTH });
    expect(plan.actions.find((a) => a.target === ".githooks/pre-commit")?.kind).toBe("conflict");
    expect(plan.warnings.join("\n")).toMatch(/pre-commit/);
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    expect(readFileSync(path, "utf8")).toContain("echo mine");
    provisionHooks({ cwd: f.dir, enforcement: BOTH, force: true });
    expect(readFileSync(path, "utf8")).toContain("af-guard.mjs");
  });

  it("refuses to overwrite a pre-existing unowned hook", () => {
    const f = fresh();
    mkdirSync(join(f.dir, ".githooks"), { recursive: true });
    writeFileSync(join(f.dir, ".githooks", "pre-push"), "#!/bin/sh\necho theirs\n", "utf8");
    const report = provisionHooks({ cwd: f.dir, enforcement: BOTH });
    expect(report.warnings.join("\n")).toMatch(/pre-push.*not written by agent-framework/);
    expect(readFileSync(join(f.dir, ".githooks", "pre-push"), "utf8")).toContain("theirs");
  });

  it("merges into an existing settings.json without disturbing other keys or hooks", () => {
    const f = fresh();
    mkdirSync(join(f.dir, ".claude"), { recursive: true });
    const existing = {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }], PostToolUse: [{ hooks: [] }] },
      env: { KEEP: "1" },
    };
    writeFileSync(join(f.dir, ".claude/settings.json"), JSON.stringify(existing), "utf8");
    provisionHooks({ cwd: f.dir, enforcement: { claude_hook: true, git_hooks: false, gateguard_compat: false } });
    const merged = JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8"));
    expect(merged.permissions).toEqual(existing.permissions);
    expect(merged.env).toEqual({ KEEP: "1" });
    expect(merged.hooks.PostToolUse).toEqual(existing.hooks.PostToolUse);
    expect(merged.hooks.PreToolUse).toHaveLength(2);
    expect(merged.hooks.PreToolUse[0].hooks[0].command).toBe("echo mine");
  });

  it("aborts before writing anything when settings.json is malformed", () => {
    const f = fresh();
    mkdirSync(join(f.dir, ".claude"), { recursive: true });
    writeFileSync(join(f.dir, ".claude/settings.json"), "{ not json", "utf8");
    expect(() => provisionHooks({ cwd: f.dir, enforcement: BOTH })).toThrow(/settings\.json.*not valid JSON/);
    expect(existsSync(join(f.dir, ".claude/hooks/claim-guard.mjs"))).toBe(false);
    expect(existsSync(join(f.dir, ".githooks"))).toBe(false);
    expect(readFileSync(join(f.dir, ".claude/settings.json"), "utf8")).toBe("{ not json");
  });

  it("removes only what it owns when enforcement is turned off", () => {
    const f = fresh();
    mkdirSync(join(f.dir, ".claude"), { recursive: true });
    writeFileSync(join(f.dir, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["x"] } }), "utf8");
    provisionHooks({ cwd: f.dir, enforcement: BOTH });
    const report = provisionHooks({ cwd: f.dir, enforcement: { claude_hook: false, git_hooks: false, gateguard_compat: false } });
    expect(report.removed.sort()).toEqual([".claude/hooks/claim-guard.mjs", ".githooks/af-guard.mjs", ".githooks/pre-commit", ".githooks/pre-push"].sort());
    expect(JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8"))).toEqual({ permissions: { allow: ["x"] } });
    expect(gitConfigHooksPath(f)).toBeNull();
    expect(getFileOwnership(readSyncManifest(f.dir))).toEqual({});
  });

  it("keeps a hook entry the user edited when turning enforcement off", () => {
    const f = fresh();
    provisionHooks({ cwd: f.dir, enforcement: { claude_hook: true, git_hooks: false, gateguard_compat: false } });
    const path = join(f.dir, ".claude/settings.json");
    const edited = JSON.parse(readFileSync(path, "utf8"));
    edited.hooks.PreToolUse[0].matcher = "Bash";
    writeFileSync(path, JSON.stringify(edited), "utf8");
    const report = provisionHooks({ cwd: f.dir, enforcement: { claude_hook: false, git_hooks: false, gateguard_compat: false } });
    expect(report.warnings.join("\n")).toMatch(/edited; left in place/);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks.PreToolUse).toHaveLength(1);
  });

  it("writes GateGuard env only when asked, never overrides a different value, and removes only its own", () => {
    const f = fresh();
    provisionHooks({ cwd: f.dir, enforcement: { claude_hook: true, git_hooks: false, gateguard_compat: false } });
    expect(JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8")).env).toBeUndefined();

    provisionHooks({ cwd: f.dir, enforcement: { claude_hook: true, git_hooks: false, gateguard_compat: true } });
    expect(JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8")).env).toEqual(GATEGUARD_ENV);

    provisionHooks({ cwd: f.dir, enforcement: { claude_hook: true, git_hooks: false, gateguard_compat: false } });
    expect(JSON.parse(readFileSync(join(f.dir, ".claude/settings.json"), "utf8")).env).toBeUndefined();

    const g = (fixture = track(createGitFixture()));
    mkdirSync(join(g.dir, ".claude"), { recursive: true });
    writeFileSync(join(g.dir, ".claude/settings.json"), JSON.stringify({ env: { GATEGUARD_EXEMPT_GLOBS: "mine/**" } }), "utf8");
    const report = provisionHooks({ cwd: g.dir, enforcement: { claude_hook: false, git_hooks: false, gateguard_compat: true } });
    expect(report.warnings.join("\n")).toMatch(/GATEGUARD_EXEMPT_GLOBS.*different value/);
    expect(JSON.parse(readFileSync(join(g.dir, ".claude/settings.json"), "utf8")).env).toEqual({ GATEGUARD_EXEMPT_GLOBS: "mine/**" });
  });

  it("does not replace another hook manager's core.hooksPath", () => {
    const f = fresh();
    f.git("config", "--local", "core.hooksPath", ".husky");
    const report = provisionHooks({ cwd: f.dir, enforcement: { claude_hook: false, git_hooks: true, gateguard_compat: false } });
    expect(report.warnings.join("\n")).toMatch(/core\.hooksPath is already ".husky".*NOT active/);
    expect(f.git("config", "--local", "--get", "core.hooksPath").trim()).toBe(".husky");
  });
});

function gitConfigHooksPath(f: GitFixture): string | null {
  try {
    return f.git("config", "--local", "--get", "core.hooksPath").trim();
  } catch {
    return null;
  }
}
