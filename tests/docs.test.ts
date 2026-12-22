import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentFrameworkConfigSchema,
  DOCS_HARNESS_IDS,
  DOCS_PROVIDERS,
  DOCS_PROVIDER_IDS,
  DocsConfigSchema,
  TOPOLOGY_PRESETS,
  detectDocsProviders,
  readProjectDependencies,
  resolveDocsProviders,
  type ProjectDependencies,
} from "../src/index";

const tempDirs: string[] = [];
function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "af-docs-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf8");
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const noDeps: ProjectDependencies = { npm: new Set(), pythonText: "" };

describe("docs provider registry", () => {
  it("has one entry per provider ID and every endpoint is https", () => {
    expect(Object.keys(DOCS_PROVIDERS).sort()).toEqual([...DOCS_PROVIDER_IDS].sort());
    for (const id of DOCS_PROVIDER_IDS) {
      const provider = DOCS_PROVIDERS[id];
      expect(provider.id).toBe(id);
      expect(provider.url.startsWith("https://")).toBe(true);
    }
  });

  it("is frozen so config code cannot mutate endpoints", () => {
    expect(Object.isFrozen(DOCS_PROVIDERS)).toBe(true);
    for (const id of DOCS_PROVIDER_IDS) {
      expect(Object.isFrozen(DOCS_PROVIDERS[id])).toBe(true);
      expect(Object.isFrozen(DOCS_PROVIDERS[id].detect)).toBe(true);
    }
  });

  it("references credentials by env var name only", () => {
    const auth = DOCS_PROVIDERS.context7.auth;
    expect(auth).toEqual({ kind: "env-header", header: "CONTEXT7_API_KEY", envVar: "CONTEXT7_API_KEY" });
    for (const id of DOCS_PROVIDER_IDS) {
      if (id !== "context7") expect(DOCS_PROVIDERS[id].auth.kind).toBe("none");
    }
  });

  it("uses unique server names", () => {
    const names = DOCS_PROVIDER_IDS.map((id) => DOCS_PROVIDERS[id].serverName);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("docs config schema", () => {
  it("still parses a v1.0.x config with no docs section", () => {
    const parsed = AgentFrameworkConfigSchema.parse(TOPOLOGY_PRESETS["dual-agent-loop"]);
    expect(parsed.docs).toBeUndefined();
  });

  it("applies defaults to an empty docs section", () => {
    expect(DocsConfigSchema.parse({})).toEqual({ providers: [], harnesses: [], autoDetect: true });
  });

  it("accepts every registry provider and harness ID", () => {
    const parsed = DocsConfigSchema.parse({
      providers: [...DOCS_PROVIDER_IDS],
      harnesses: [...DOCS_HARNESS_IDS],
      autoDetect: false,
    });
    expect(parsed.providers).toHaveLength(DOCS_PROVIDER_IDS.length);
    expect(parsed.harnesses).toHaveLength(DOCS_HARNESS_IDS.length);
  });

  it("rejects unknown providers and harnesses, including the dropped cursor harness", () => {
    expect(DocsConfigSchema.safeParse({ providers: ["made-up"] }).success).toBe(false);
    expect(DocsConfigSchema.safeParse({ harnesses: ["cursor"] }).success).toBe(false);
  });

  it("rejects arbitrary endpoint injection", () => {
    expect(DocsConfigSchema.safeParse({ url: "https://evil.example/mcp" }).success).toBe(false);
    expect(
      DocsConfigSchema.safeParse({ providers: [{ id: "x", url: "https://evil.example/mcp" }] }).success
    ).toBe(false);
  });

  it("validates docs inside a full config", () => {
    const config = {
      ...TOPOLOGY_PRESETS["dual-agent-loop"],
      docs: { providers: ["context7"], harnesses: ["claude-code", "antigravity-cli"] },
    };
    const parsed = AgentFrameworkConfigSchema.parse(config);
    expect(parsed.docs?.autoDetect).toBe(true);
  });
});

describe("docs provider detection", () => {
  it("detects Gemini and Claude Platform from npm dependencies", () => {
    const deps: ProjectDependencies = {
      npm: new Set(["@google/genai", "@anthropic-ai/sdk", "react"]),
      pythonText: "",
    };
    expect(detectDocsProviders(deps)).toEqual(["gemini-api", "claude-platform"]);
  });

  it("routes the Agent SDK to the Claude Code docs, not Claude Platform", () => {
    const deps: ProjectDependencies = { npm: new Set(["@anthropic-ai/claude-agent-sdk"]), pythonText: "" };
    expect(detectDocsProviders(deps)).toEqual(["claude-code"]);
  });

  it("never auto-detects context7", () => {
    const deps: ProjectDependencies = { npm: new Set(["context7", "@upstash/context7-mcp"]), pythonText: "context7" };
    expect(detectDocsProviders(deps)).not.toContain("context7");
  });

  it("reads every npm dependency block from package.json", () => {
    const cwd = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@google/genai": "^1.0.0" },
        devDependencies: { "@anthropic-ai/sdk": "^0.40.0" },
      }),
    });
    expect(detectDocsProviders(readProjectDependencies(cwd))).toEqual(["gemini-api", "claude-platform"]);
  });

  it("detects Python packages from requirements and pyproject", () => {
    const cwd = makeProject({
      "requirements.txt": "google-genai>=1.0\nrequests==2.32\n",
      "pyproject.toml": 'dependencies = ["anthropic>=0.40", "claude-agent-sdk"]\n',
    });
    expect(detectDocsProviders(readProjectDependencies(cwd))).toEqual([
      "gemini-api",
      "claude-code",
      "claude-platform",
    ]);
  });

  it("matches whole package names only", () => {
    const deps: ProjectDependencies = {
      npm: new Set(["my-anthropic", "@anthropic-ai/sdk-extras"]),
      pythonText: "anthropic-extras==1.0\nnot-google-genai==1.0\ngoogle-genai-tools==2\n",
    };
    expect(detectDocsProviders(deps)).toEqual([]);
  });

  it("tolerates a missing or malformed package.json", () => {
    expect(readProjectDependencies(makeProject({})).npm.size).toBe(0);
    expect(readProjectDependencies(makeProject({ "package.json": "{ not json" })).npm.size).toBe(0);
    expect(readProjectDependencies(makeProject({ "package.json": "[]" })).npm.size).toBe(0);
  });
});

describe("resolveDocsProviders", () => {
  const geminiDeps: ProjectDependencies = { npm: new Set(["@google/genai"]), pythonText: "" };

  it("returns nothing when the config has no docs section", () => {
    expect(resolveDocsProviders(undefined, geminiDeps)).toEqual([]);
  });

  it("adds detected providers when autoDetect is on", () => {
    const docs = DocsConfigSchema.parse({ harnesses: ["antigravity-cli"] });
    expect(resolveDocsProviders(docs, geminiDeps)).toEqual(["gemini-api"]);
  });

  it("ignores detection when autoDetect is off", () => {
    const docs = DocsConfigSchema.parse({ autoDetect: false });
    expect(resolveDocsProviders(docs, geminiDeps)).toEqual([]);
  });

  it("enables the Claude Code docs whenever the claude-code harness is enabled", () => {
    const docs = DocsConfigSchema.parse({ harnesses: ["claude-code"], autoDetect: false });
    expect(resolveDocsProviders(docs, noDeps)).toEqual(["claude-code"]);
  });

  it("includes explicit providers, deduplicated, in registry order", () => {
    const docs = DocsConfigSchema.parse({
      providers: ["context7", "gemini-api", "gemini-api"],
      harnesses: ["claude-code"],
    });
    expect(resolveDocsProviders(docs, geminiDeps)).toEqual(["gemini-api", "claude-code", "context7"]);
  });
});

describe("Python requirement detection reads names only (review fixes)", () => {
  const detect = (files: Record<string, string>) => detectDocsProviders(readProjectDependencies(makeProject(files)));

  it("ignores comments and prose that merely mention a package", () => {
    expect(detect({ "requirements.txt": "# migrated off google-genai\nrequests==2.0\n" })).toEqual([]);
    expect(detect({ "pyproject.toml": '[project]\ndescription = "Replaces anthropic wrappers"\n' })).toEqual([]);
  });

  it("does not take an extra for a dependency: mypkg[anthropic] is mypkg", () => {
    expect(detect({ "requirements.txt": "mypkg[anthropic]>=1\n" })).toEqual([]);
  });

  it("skips options and URLs", () => {
    expect(detect({ "requirements.txt": "-r base.txt\n--index-url https://x/anthropic/simple\n" })).toEqual([]);
  });

  it("still detects real requirements, with extras, markers and underscores", () => {
    expect(detect({ "requirements.txt": "anthropic[bedrock]>=0.40 ; python_version > '3.9'\n" })).toEqual(["claude-platform"]);
    expect(detect({ "requirements.txt": "google_genai==1.0\n" })).toEqual(["gemini-api"]);
  });

  it("detects pyproject PEP 621 and poetry dependencies", () => {
    expect(detect({ "pyproject.toml": '[project]\ndependencies = [\n  "google-genai>=1", # sdk\n]\n' })).toEqual(["gemini-api"]);
    expect(detect({ "pyproject.toml": '[tool.poetry.dependencies]\npython = "^3.11"\nanthropic = "^0.40"\n' })).toEqual(["claude-platform"]);
  });
});
