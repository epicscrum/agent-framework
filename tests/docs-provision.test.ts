import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOCS_RULES_PATH,
  DocsConfigError,
  DocsConfigSchema,
  SYNC_MANIFEST_PATH,
  provisionDocs,
  type DocsConfig,
} from "../src/index";
import { sha256Hex, stableStringify } from "../src/docs/fingerprint";

const tempDirs: string[] = [];
function makeProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "af-provision-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const read = (cwd: string, file: string): string => readFileSync(join(cwd, file), "utf8");
const json = (cwd: string, file: string) => JSON.parse(read(cwd, file));
const has = (cwd: string, file: string): boolean => existsSync(join(cwd, file));
const cfg = (value: Record<string, unknown>): DocsConfig => DocsConfigSchema.parse(value);
const run = (cwd: string, docs: DocsConfig | undefined, force = false) =>
  provisionDocs({ cwd, docs, version: "1.1.0", force });

/** Every file under cwd with its content, for before/after comparisons. */
function snapshot(cwd: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, snapshot(cwd, rel));
    else out[rel] = read(cwd, rel);
  }
  return out;
}

const GEMINI_PROJECT = { "package.json": JSON.stringify({ dependencies: { "@google/genai": "^1.0.0" } }) };
const ALL_HARNESSES = cfg({ harnesses: ["claude-code", "antigravity-cli", "codex"] });

describe("provisionDocs", () => {
  it("does nothing at all for a repo that never opted in", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    const before = snapshot(cwd);
    const report = run(cwd, undefined);
    expect(snapshot(cwd)).toEqual(before);
    expect(report).toMatchObject({ providers: [], written: [], warnings: [], agentsLines: [], hints: [] });
  });

  it("provisions every enabled harness, the rules file, the CLAUDE.md import and the manifest", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    const report = run(cwd, ALL_HARNESSES);

    expect(report.providers).toEqual(["gemini-api", "claude-code"]);
    expect([...report.written].sort()).toEqual([".agents/mcp_config.json", ".codex/config.toml", ".mcp.json"]);

    expect(Object.keys(json(cwd, ".mcp.json").mcpServers)).toEqual(["geminiDocs", "claude-code-docs"]);
    expect(json(cwd, ".agents/mcp_config.json").mcpServers.geminiDocs).toEqual({
      serverUrl: "https://gemini-api-docs-mcp.dev",
    });
    expect(read(cwd, ".codex/config.toml")).toContain("[mcp_servers.geminiDocs]");

    expect(read(cwd, DOCS_RULES_PATH)).toContain("gemini_search_docs");
    expect(read(cwd, "CLAUDE.md")).toMatch(/^@AGENTS\.md$/m);
    expect(report.claudeMd).toBe("added");
    expect(report.agentsLines).toHaveLength(1);
    expect(report.hints.join("\n")).toContain("/mcp");

    const manifest = json(cwd, SYNC_MANIFEST_PATH);
    expect(Object.keys(manifest["agent-framework"].mcp).sort()).toEqual([
      ".agents/mcp_config.json",
      ".codex/config.toml",
      ".mcp.json",
    ]);
  });

  it("is idempotent: a second run changes no file and writes nothing", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    run(cwd, ALL_HARNESSES);
    const before = snapshot(cwd);
    const second = run(cwd, ALL_HARNESSES);
    expect(second.written).toEqual([]);
    expect(second.warnings).toEqual([]);
    expect(snapshot(cwd)).toEqual(before);
  });

  it("preserves the user's own servers and CLAUDE.md content", () => {
    const cwd = makeProject({
      ...GEMINI_PROJECT,
      ".mcp.json": JSON.stringify({ mcpServers: { mine: { command: "node", args: ["s.js"] } } }, null, 2),
      "CLAUDE.md": "# My Project\n\nUse tabs.\n",
    });
    run(cwd, cfg({ harnesses: ["claude-code"] }));
    expect(json(cwd, ".mcp.json").mcpServers.mine).toEqual({ command: "node", args: ["s.js"] });
    expect(read(cwd, "CLAUDE.md").startsWith("# My Project\n\nUse tabs.")).toBe(true);
  });

  it("removes only the disabled provider's entries", () => {
    const cwd = makeProject({
      ...GEMINI_PROJECT,
      ".mcp.json": JSON.stringify({ mcpServers: { mine: { command: "node" } } }),
    });
    run(cwd, cfg({ harnesses: ["claude-code"] }));
    run(cwd, cfg({ harnesses: ["claude-code"], autoDetect: false }));
    expect(Object.keys(json(cwd, ".mcp.json").mcpServers)).toEqual(["mine", "claude-code-docs"]);
  });

  it("cleans up everything it wrote when the docs section is removed", () => {
    const cwd = makeProject({
      ...GEMINI_PROJECT,
      ".mcp.json": JSON.stringify({ mcpServers: { mine: { command: "node" } } }),
      "CLAUDE.md": "# My Project\n",
    });
    run(cwd, ALL_HARNESSES);
    const report = run(cwd, undefined);

    expect(json(cwd, ".mcp.json").mcpServers).toEqual({ mine: { command: "node" } });
    expect(json(cwd, ".agents/mcp_config.json").mcpServers).toEqual({});
    expect(has(cwd, DOCS_RULES_PATH)).toBe(false);
    expect(read(cwd, "CLAUDE.md")).toBe("# My Project\n");
    expect(json(cwd, SYNC_MANIFEST_PATH)).toEqual({ version: 1 });
    expect(report.agentsLines).toEqual([]);
  });

  it("cleans up a harness that was disabled, leaving the others in place", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    run(cwd, ALL_HARNESSES);
    run(cwd, cfg({ harnesses: ["claude-code"] }));
    expect(json(cwd, ".agents/mcp_config.json").mcpServers).toEqual({});
    expect(read(cwd, ".codex/config.toml").trim()).toBe("");
    expect(Object.keys(json(cwd, ".mcp.json").mcpServers)).toContain("geminiDocs");
    expect(Object.keys(json(cwd, SYNC_MANIFEST_PATH)["agent-framework"].mcp)).toEqual([".mcp.json"]);
  });

  it("warns about a same-name entry it does not own, then overwrites it only with force", () => {
    const mirror = { type: "http", url: "https://my-mirror.example/mcp" };
    const cwd = makeProject({
      ...GEMINI_PROJECT,
      ".mcp.json": JSON.stringify({ mcpServers: { geminiDocs: mirror } }),
    });
    const first = run(cwd, cfg({ harnesses: ["claude-code"] }));
    expect(first.warnings.join("\n")).toContain('"geminiDocs"');
    expect(first.warnings.join("\n")).toContain("--force");
    expect(json(cwd, ".mcp.json").mcpServers.geminiDocs).toEqual(mirror);

    run(cwd, cfg({ harnesses: ["claude-code"] }), true);
    expect(json(cwd, ".mcp.json").mcpServers.geminiDocs.url).toBe("https://gemini-api-docs-mcp.dev");
  });

  it("writes nothing when any target file is malformed", () => {
    const cwd = makeProject({ ...GEMINI_PROJECT, ".mcp.json": "{ not json" });
    const before = snapshot(cwd);
    expect(() => run(cwd, ALL_HARNESSES)).toThrow(DocsConfigError);
    expect(snapshot(cwd)).toEqual(before);
    expect(has(cwd, SYNC_MANIFEST_PATH)).toBe(false);
    expect(has(cwd, ".agents/mcp_config.json")).toBe(false);
  });

  it("does not add a second @AGENTS.md import when CLAUDE.md already has one", () => {
    const cwd = makeProject({ ...GEMINI_PROJECT, "CLAUDE.md": "# P\n\n@AGENTS.md\n" });
    const report = run(cwd, cfg({ harnesses: ["claude-code"] }));
    expect(report.claudeMd).toBe("already-imported");
    expect(read(cwd, "CLAUDE.md")).toBe("# P\n\n@AGENTS.md\n");
  });

  it("skips CLAUDE.md entirely when the claude-code harness is not enabled", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    run(cwd, cfg({ harnesses: ["antigravity-cli"] }));
    expect(has(cwd, "CLAUDE.md")).toBe(false);
  });

  it("explains an empty harness list instead of silently doing nothing", () => {
    const cwd = makeProject(GEMINI_PROJECT);
    const report = run(cwd, cfg({ providers: ["gemini-api"] }));
    expect(report.written).toEqual([]);
    expect(report.hints.join("\n")).toContain("harnesses is empty");
    expect(has(cwd, DOCS_RULES_PATH)).toBe(false);
  });

  it("reports context7 as skipped for Antigravity but writes it for Claude Code", () => {
    const cwd = makeProject({});
    const report = run(cwd, cfg({ providers: ["context7"], harnesses: ["claude-code", "antigravity-cli"] }));
    expect(report.warnings.join("\n")).toContain(".agents/mcp_config.json: context7 skipped");
    expect(json(cwd, ".mcp.json").mcpServers.context7.headers).toEqual({ CONTEXT7_API_KEY: "${CONTEXT7_API_KEY}" });
    expect(has(cwd, ".agents/mcp_config.json")).toBe(false); // context7 is skipped and claude-code docs are Claude-only
    expect(report.hints.join("\n")).toContain("CONTEXT7_API_KEY");
  });

  it("detects providers from the project's dependencies", () => {
    const cwd = makeProject({
      "package.json": JSON.stringify({ dependencies: { "@anthropic-ai/sdk": "^0.40.0" } }),
    });
    const report = run(cwd, cfg({ harnesses: ["antigravity-cli"] }));
    expect(report.providers).toEqual(["claude-platform"]);
    expect(json(cwd, ".agents/mcp_config.json").mcpServers["claude-platform-docs"].serverUrl).toBe(
      "https://platform.claude.com/docs/mcp"
    );
  });
});

describe("Antigravity hint with nothing to allow", () => {
  it("drops the permission sentence when only context7 is enabled", () => {
    const cwd = makeProject({});
    const report = run(cwd, cfg({ providers: ["context7"], harnesses: ["antigravity-cli"], autoDetect: false }));
    const hints = report.hints.join("\n");
    expect(hints).toContain("until the workspace is trusted.");
    expect(hints).not.toContain("allow  in");
    expect(hints).not.toContain("unattended");
  });

  it("still names the servers to allow when a no-auth provider is enabled", () => {
    const cwd = makeProject({});
    const report = run(cwd, cfg({ providers: ["gemini-api"], harnesses: ["antigravity-cli"], autoDetect: false }));
    expect(report.hints.join("\n")).toContain("allow mcp(geminiDocs/*) in its permissions");
  });
});

describe("claude-code docs are scoped to Claude harnesses", () => {
  const names = (cwd: string, file: string) => Object.keys(json(cwd, file).mcpServers).sort();

  it("writes claude-code-docs to .mcp.json but not to Antigravity, Gemini CLI or Codex", () => {
    const cwd = makeProject({});
    run(cwd, cfg({ providers: ["gemini-api"], harnesses: ["claude-code", "antigravity-cli", "gemini-cli", "codex"] }));
    expect(names(cwd, ".mcp.json")).toEqual(["claude-code-docs", "geminiDocs"]);
    expect(names(cwd, ".agents/mcp_config.json")).toEqual(["geminiDocs"]);
    expect(names(cwd, ".gemini/settings.json")).toEqual(["geminiDocs"]);
    expect(read(cwd, ".codex/config.toml")).not.toContain("claude-code-docs");
  });

  it("does not add it for VS Code alone, but the shared .mcp.json keeps it when claude-code is also enabled", () => {
    const vscodeOnly = makeProject({});
    const report = run(vscodeOnly, cfg({ providers: ["claude-code", "gemini-api"], harnesses: ["vscode"], autoDetect: false }));
    expect(names(vscodeOnly, ".mcp.json")).toEqual(["geminiDocs"]);
    expect(report.warnings.join("\n")).toContain("claude-code docs are enabled but none of its harnesses (claude-code) are configured");
    const both = makeProject({});
    run(both, cfg({ providers: ["gemini-api"], harnesses: ["claude-code", "vscode"] }));
    expect(names(both, ".mcp.json")).toEqual(["claude-code-docs", "geminiDocs"]);
  });

  it("warns and writes nothing when it is enabled by dependency but no Claude harness is configured", () => {
    const cwd = makeProject({
      "package.json": JSON.stringify({ dependencies: { "@anthropic-ai/claude-agent-sdk": "^1.0.0" } }),
    });
    const report = run(cwd, cfg({ harnesses: ["antigravity-cli"] }));
    expect(report.providers).toEqual([]);
    expect(report.warnings.join("\n")).toContain("claude-code docs are enabled but none of its harnesses (claude-code) are configured");
    expect(has(cwd, ".agents/mcp_config.json")).toBe(false);
    expect(has(cwd, DOCS_RULES_PATH)).toBe(false);
  });

  it("keeps the rules and Antigravity hint to servers each harness actually has", () => {
    const cwd = makeProject({});
    const report = run(cwd, cfg({ providers: ["gemini-api"], harnesses: ["claude-code", "antigravity-cli"] }));
    const rules = read(cwd, DOCS_RULES_PATH);
    expect(rules).toContain("`claude-code-docs`");
    expect(rules).toContain("configured for Claude Code only");
    expect(rules).toContain("`mcp(geminiDocs/*)`");
    expect(rules).not.toContain("mcp(claude-code-docs/*)");
    expect(report.hints.join("\n")).toContain("allow mcp(geminiDocs/*) in its permissions");
    expect(report.hints.join("\n")).not.toContain("mcp(claude-code-docs/*)");
  });

  it("removes a claude-code-docs entry an earlier version wrote into a non-Claude file", () => {
    const cwd = makeProject({});
    const docs = cfg({ providers: ["gemini-api"], harnesses: ["claude-code", "antigravity-cli"] });
    run(cwd, docs);
    // Reproduce the 1.1.0 state: claude-code-docs written to the Antigravity file and recorded as ours.
    const legacy = { serverUrl: "https://code.claude.com/docs/mcp" };
    const file = json(cwd, ".agents/mcp_config.json");
    file.mcpServers["claude-code-docs"] = legacy;
    writeFileSync(join(cwd, ".agents/mcp_config.json"), JSON.stringify(file, null, 2) + "\n", "utf8");
    const manifest = json(cwd, SYNC_MANIFEST_PATH);
    manifest["agent-framework"].mcp[".agents/mcp_config.json"]["claude-code-docs"] = sha256Hex(stableStringify(legacy));
    writeFileSync(join(cwd, SYNC_MANIFEST_PATH), JSON.stringify(manifest, null, 2) + "\n", "utf8");

    run(cwd, docs);
    expect(names(cwd, ".agents/mcp_config.json")).toEqual(["geminiDocs"]);
    expect(names(cwd, ".mcp.json")).toEqual(["claude-code-docs", "geminiDocs"]);
  });
});
