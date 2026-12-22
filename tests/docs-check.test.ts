import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DOCS_RULES_PATH,
  DocsConfigSchema,
  TOPOLOGY_PRESETS,
  checkDocsEndpoints,
  checkDocsMcp,
  provisionDocs,
  validateBinaryLoop,
  type DocsConfig,
} from "../src/index";

const tempDirs: string[] = [];
function makeProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "af-check-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const GEMINI_DEPS = JSON.stringify({ dependencies: { "@google/genai": "^1.0.0" } });
const cfg = (value: Record<string, unknown>): DocsConfig => DocsConfigSchema.parse(value);
const read = (cwd: string, file: string): string => readFileSync(join(cwd, file), "utf8");
const write = (cwd: string, file: string, text: string): void => writeFileSync(join(cwd, file), text, "utf8");

/** A repo that opted in and has been synced, mirroring what `init` + `sync` leave behind. */
function syncedProject(docs: DocsConfig, version = "1.1.0"): string {
  const cwd = makeProject({ "package.json": GEMINI_DEPS });
  write(cwd, "agent-framework.config.json", JSON.stringify({ ...TOPOLOGY_PRESETS["dual-agent-loop"], docs }));
  provisionDocs({ cwd, docs, version });
  return cwd;
}

describe("checkDocsMcp", () => {
  it("returns nothing for a repo that never opted in", () => {
    const cwd = makeProject({ "package.json": GEMINI_DEPS });
    write(cwd, "agent-framework.config.json", JSON.stringify(TOPOLOGY_PRESETS["dual-agent-loop"]));
    expect(checkDocsMcp(cwd)).toBeNull();
    expect(checkDocsMcp(makeProject())).toBeNull();
  });

  it("passes for a freshly synced repo and counts its entries", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code", "antigravity-cli"] }));
    const result = checkDocsMcp(cwd);
    expect(result).toMatchObject({ name: "docs_mcp", ok: true });
    expect(result?.details).toBe("3 docs MCP entries in sync across 2 files");
  });

  it("does not treat a managed-block version bump as drift", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }), "9.9.9");
    expect(checkDocsMcp(cwd)?.ok).toBe(true);
  });

  it("does not treat a provider skipped for a harness as drift", () => {
    const cwd = syncedProject(cfg({ providers: ["context7"], harnesses: ["claude-code", "antigravity-cli"] }));
    expect(checkDocsMcp(cwd)?.ok).toBe(true);
  });

  it("fails when a managed entry is missing", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    const mcp = JSON.parse(read(cwd, ".mcp.json"));
    delete mcp.mcpServers.geminiDocs;
    write(cwd, ".mcp.json", JSON.stringify(mcp));
    const result = checkDocsMcp(cwd);
    expect(result?.ok).toBe(false);
    expect(result?.details).toContain('.mcp.json: "geminiDocs" is missing or out of date');
    expect(result?.details).toContain("sync");
  });

  it("fails when a managed entry was edited", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    const mcp = JSON.parse(read(cwd, ".mcp.json"));
    mcp.mcpServers.geminiDocs.url = "https://elsewhere.example/mcp";
    write(cwd, ".mcp.json", JSON.stringify(mcp));
    const result = checkDocsMcp(cwd);
    expect(result?.ok).toBe(false);
    expect(result?.details).toContain('"geminiDocs" was edited');
  });

  it("fails when the rules file is missing", () => {
    const cwd = syncedProject(cfg({ harnesses: ["antigravity-cli"] }));
    rmSync(join(cwd, DOCS_RULES_PATH));
    expect(checkDocsMcp(cwd)?.details).toContain("docs-mcp.md is missing or out of date");
  });

  it("fails when CLAUDE.md no longer imports AGENTS.md", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    write(cwd, "CLAUDE.md", "# Mine\n");
    expect(checkDocsMcp(cwd)?.details).toContain("CLAUDE.md does not import @AGENTS.md");
  });

  it("fails when the docs section was removed but entries remain", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    write(cwd, "agent-framework.config.json", JSON.stringify(TOPOLOGY_PRESETS["dual-agent-loop"]));
    const result = checkDocsMcp(cwd);
    expect(result?.ok).toBe(false);
    expect(result?.details).toContain("is no longer enabled");
    expect(result?.details).toContain("docs-mcp.md is stale");
  });

  it("reports a malformed target file as a failed check instead of throwing", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    write(cwd, ".mcp.json", "{ nope");
    const result = checkDocsMcp(cwd);
    expect(result?.ok).toBe(false);
    expect(result?.details).toContain(".mcp.json");
  });

  it("passes when docs is enabled but nothing is active", () => {
    const cwd = makeProject({ "package.json": GEMINI_DEPS });
    write(cwd, "agent-framework.config.json", JSON.stringify({ ...TOPOLOGY_PRESETS["dual-agent-loop"], docs: cfg({}) }));
    expect(checkDocsMcp(cwd)).toMatchObject({ ok: true, details: "no docs MCP servers enabled" });
  });

  it("never modifies any file", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code", "codex"] }));
    const before = [".mcp.json", ".codex/config.toml", "CLAUDE.md", DOCS_RULES_PATH].map((f) => read(cwd, f));
    checkDocsMcp(cwd);
    const after = [".mcp.json", ".codex/config.toml", "CLAUDE.md", DOCS_RULES_PATH].map((f) => read(cwd, f));
    expect(after).toEqual(before);
  });
});

describe("validateBinaryLoop docs_mcp gate", () => {
  it("adds no docs_mcp check for repos that never opted in", () => {
    const report = validateBinaryLoop({ cwd: makeProject(), skipCommands: true });
    expect(report.checks.map((c) => c.name)).not.toContain("docs_mcp");
  });

  it("includes docs_mcp and fails the loop on drift", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    expect(validateBinaryLoop({ cwd, skipCommands: true }).checks.find((c) => c.name === "docs_mcp")?.ok).toBe(true);

    rmSync(join(cwd, ".mcp.json"));
    const report = validateBinaryLoop({ cwd, skipCommands: true });
    expect(report.checks.find((c) => c.name === "docs_mcp")?.ok).toBe(false);
    expect(report.ok).toBe(false);
  });
});

function stubFetch(handler: (url: string, init: RequestInit) => Promise<{ status: number }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return handler(String(url), init ?? {});
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("checkDocsEndpoints", () => {
  it("returns nothing when docs is not enabled", async () => {
    const cwd = makeProject();
    const { fetchImpl, calls } = stubFetch(async () => ({ status: 200 }));
    expect(await checkDocsEndpoints(cwd, { fetchImpl })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("treats any non-5xx reply, including 405, as reachable", async () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    const { fetchImpl, calls } = stubFetch(async () => ({ status: 405 }));
    const results = await checkDocsEndpoints(cwd, { fetchImpl });
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results[0].details).toContain("reachable (HTTP 405)");
    expect(calls.map((c) => c.url)).toEqual(["https://gemini-api-docs-mcp.dev", "https://code.claude.com/docs/mcp"]);
  });

  it("fails when an endpoint returns 404 or 410", async () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    const { fetchImpl } = stubFetch(async (url) => ({ status: url.includes("gemini") ? 404 : 200 }));
    const results = await checkDocsEndpoints(cwd, { fetchImpl });
    expect(results.find((r) => r.name.endsWith("geminiDocs"))).toMatchObject({ ok: false });
    expect(results.find((r) => r.name.endsWith("claude-code-docs"))).toMatchObject({ ok: true });
  });

  it("skips instead of failing on network errors, timeouts and 5xx", async () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    const offline = stubFetch(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    });
    const down = stubFetch(async () => ({ status: 503 }));
    for (const { fetchImpl } of [offline, down]) {
      const results = await checkDocsEndpoints(cwd, { fetchImpl });
      expect(results.every((r) => r.ok && r.details.startsWith("SKIPPED"))).toBe(true);
    }
  });

  it("skips context7 without a key, and never sends the key when it has one", async () => {
    const cwd = syncedProject(cfg({ providers: ["context7"], harnesses: ["claude-code"], autoDetect: false }));

    const noKey = stubFetch(async () => ({ status: 200 }));
    const skipped = await checkDocsEndpoints(cwd, { fetchImpl: noKey.fetchImpl, env: {} });
    expect(skipped.find((r) => r.name.endsWith("context7"))?.details).toBe("SKIPPED: CONTEXT7_API_KEY is not set");
    expect(noKey.calls.map((c) => c.url)).not.toContain("https://mcp.context7.com/mcp");

    const withKey = stubFetch(async () => ({ status: 200 }));
    await checkDocsEndpoints(cwd, { fetchImpl: withKey.fetchImpl, env: { CONTEXT7_API_KEY: "ctx7sk-secret" } });
    const probe = withKey.calls.find((c) => c.url === "https://mcp.context7.com/mcp");
    expect(probe).toBeDefined();
    expect(JSON.stringify(probe?.init)).not.toContain("ctx7sk-secret");
  });

  it("only ever probes allowlisted registry endpoints", async () => {
    const cwd = syncedProject(cfg({ providers: ["context7"], harnesses: ["claude-code", "codex"] }));
    const { fetchImpl, calls } = stubFetch(async () => ({ status: 200 }));
    await checkDocsEndpoints(cwd, { fetchImpl, env: { CONTEXT7_API_KEY: "x" } });
    const allowed = new Set([
      "https://gemini-api-docs-mcp.dev",
      "https://code.claude.com/docs/mcp",
      "https://platform.claude.com/docs/mcp",
      "https://mcp.context7.com/mcp",
    ]);
    for (const call of calls) expect(allowed.has(call.url)).toBe(true);
  });
});

describe("no secrets on disk", () => {
  it("never writes a CONTEXT7_API_KEY value into any generated file", () => {
    const secret = "ctx7sk-live-0123456789abcdef";
    const previous = process.env.CONTEXT7_API_KEY;
    process.env.CONTEXT7_API_KEY = secret;
    try {
      const cwd = syncedProject(
        cfg({ providers: ["context7"], harnesses: ["claude-code", "antigravity-cli", "gemini-cli", "codex"] })
      );
      const files = [
        ".mcp.json",
        ".agents/mcp_config.json",
        ".gemini/settings.json",
        ".codex/config.toml",
        "CLAUDE.md",
        "agent-framework.config.json",
        ".epicscrum/sync-manifest.json",
        DOCS_RULES_PATH,
      ];
      for (const file of files) {
        if (existsSync(join(cwd, file))) expect(read(cwd, file)).not.toContain(secret);
      }
      expect(read(cwd, ".mcp.json")).toContain("${CONTEXT7_API_KEY}");
    } finally {
      if (previous === undefined) delete process.env.CONTEXT7_API_KEY;
      else process.env.CONTEXT7_API_KEY = previous;
    }
  });
});

describe("invalid config is not silent (review fixes)", () => {
  it("fails when the docs section is invalid", () => {
    const cwd = makeProject({ "package.json": GEMINI_DEPS });
    write(cwd, "agent-framework.config.json", JSON.stringify({ ...TOPOLOGY_PRESETS["dual-agent-loop"], docs: { harnesses: ["cursor"] } }));
    const result = checkDocsMcp(cwd);
    expect(result).toMatchObject({ name: "docs_mcp", ok: false });
    expect(result?.details).toContain("invalid docs section");
    expect(result?.details).toContain("docs.harnesses");
  });

  it("does not add a failure to a repo that never opted in, even if other config fields are wrong", () => {
    const cwd = makeProject({});
    write(cwd, "agent-framework.config.json", JSON.stringify({ topology: "nonsense" }));
    expect(checkDocsMcp(cwd)).toBeNull();
  });

  it("fails on unparseable JSON only when this package owns entries", () => {
    const cwd = syncedProject(cfg({ harnesses: ["claude-code"] }));
    write(cwd, "agent-framework.config.json", "{ not json");
    expect(checkDocsMcp(cwd)).toMatchObject({ ok: false });
    const clean = makeProject({});
    write(clean, "agent-framework.config.json", "{ not json");
    expect(checkDocsMcp(clean)).toBeNull();
  });

  it("probes no endpoints for an invalid config", async () => {
    const cwd = makeProject({});
    write(cwd, "agent-framework.config.json", JSON.stringify({ docs: { providers: ["nope"] } }));
    expect(await checkDocsEndpoints(cwd)).toEqual([]);
  });
});
