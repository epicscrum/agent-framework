import { describe, expect, it } from "vitest";
import {
  CODEX_BEGIN_MARKER,
  CODEX_END_MARKER,
  DocsConfigError,
  applyCodexToml,
  applyHarnessTarget,
  applyJsonServers,
  buildServerEntries,
  resolveHarnessTargets,
} from "../src/index";
import { sha256Hex, stableStringify } from "../src/docs/fingerprint";

const FILE = ".mcp.json";
const mcp = (providers: Parameters<typeof buildServerEntries>[1]) =>
  buildServerEntries("mcp-json", providers).entries;
const codex = (providers: Parameters<typeof buildServerEntries>[1]) =>
  buildServerEntries("codex-toml", providers).entries;
const servers = (text: string) => JSON.parse(text).mcpServers as Record<string, unknown>;

describe("resolveHarnessTargets", () => {
  it("writes one shared .mcp.json for claude-code and vscode", () => {
    const targets = resolveHarnessTargets(["vscode", "claude-code"]);
    expect(targets).toEqual([{ file: ".mcp.json", format: "mcp-json", harnesses: ["claude-code", "vscode"] }]);
  });

  it("maps every harness to its own file, never .vscode/mcp.json or .cursor", () => {
    const targets = resolveHarnessTargets(["claude-code", "antigravity-cli", "gemini-cli", "codex"]);
    expect(targets.map((t) => t.file)).toEqual([
      ".mcp.json",
      ".agents/mcp_config.json",
      ".gemini/settings.json",
      ".codex/config.toml",
    ]);
  });

  it("returns nothing for no harnesses", () => {
    expect(resolveHarnessTargets([])).toEqual([]);
  });
});

describe("buildServerEntries", () => {
  it("uses type http + url for .mcp.json", () => {
    expect(mcp(["gemini-api"]).geminiDocs).toEqual({ type: "http", url: "https://gemini-api-docs-mcp.dev" });
  });

  it("uses serverUrl for Antigravity and httpUrl for Gemini CLI", () => {
    expect(buildServerEntries("antigravity-json", ["gemini-api"]).entries.geminiDocs).toEqual({
      serverUrl: "https://gemini-api-docs-mcp.dev",
    });
    expect(buildServerEntries("gemini-json", ["gemini-api"]).entries.geminiDocs).toEqual({
      httpUrl: "https://gemini-api-docs-mcp.dev",
    });
  });

  it("references the context7 key by env var, never by value", () => {
    const entry = mcp(["context7"]).context7 as { headers: Record<string, string> };
    expect(entry.headers).toEqual({ CONTEXT7_API_KEY: "${CONTEXT7_API_KEY}" });
    const toml = codex(["context7"]).context7 as { env_http_headers: Record<string, string> };
    expect(toml.env_http_headers).toEqual({ CONTEXT7_API_KEY: "CONTEXT7_API_KEY" });
  });

  it("skips context7 for Antigravity and Gemini CLI with a reason", () => {
    for (const format of ["antigravity-json", "gemini-json"] as const) {
      const built = buildServerEntries(format, ["gemini-api", "context7"]);
      expect(Object.keys(built.entries)).toEqual(["geminiDocs"]);
      expect(built.skipped).toHaveLength(1);
      expect(built.skipped[0].provider).toBe("context7");
    }
  });

  it("does not emit a secret value even when the env var is set", () => {
    process.env.CONTEXT7_API_KEY = "ctx7sk-super-secret-value";
    try {
      const all = [
        JSON.stringify(mcp(["context7"])),
        JSON.stringify(codex(["context7"])),
        applyCodexToml(null, codex(["context7"]), { file: "c.toml" }).text,
        applyJsonServers(null, mcp(["context7"]), { file: FILE }).text,
      ].join("\n");
      expect(all).not.toContain("ctx7sk-super-secret-value");
    } finally {
      delete process.env.CONTEXT7_API_KEY;
    }
  });
});

describe("applyJsonServers", () => {
  it("creates a new file with the entries", () => {
    const result = applyJsonServers(null, mcp(["gemini-api", "claude-code"]), { file: FILE });
    expect(result.changed).toBe(true);
    expect(Object.keys(servers(result.text))).toEqual(["geminiDocs", "claude-code-docs"]);
    expect(result.text.endsWith("\n")).toBe(true);
    expect(Object.keys(result.owned).sort()).toEqual(["claude-code-docs", "geminiDocs"]);
  });

  it("preserves foreign servers and unrelated top-level keys", () => {
    const existing = JSON.stringify({ theme: "dark", mcpServers: { mine: { command: "node", args: ["x.js"] } } }, null, 2);
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE });
    const parsed = JSON.parse(result.text);
    expect(parsed.theme).toBe("dark");
    expect(parsed.mcpServers.mine).toEqual({ command: "node", args: ["x.js"] });
    expect(parsed.mcpServers.geminiDocs.url).toBe("https://gemini-api-docs-mcp.dev");
  });

  it("is idempotent: a second run returns the original text unchanged", () => {
    const first = applyJsonServers(null, mcp(["gemini-api"]), { file: FILE });
    const second = applyJsonServers(first.text, mcp(["gemini-api"]), { file: FILE, previous: first.owned });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.owned).toEqual(first.owned);
  });

  it("returns hand-formatted files byte-for-byte when nothing changes", () => {
    const entries = mcp(["gemini-api"]);
    const handFormatted = `{ "mcpServers": { "geminiDocs": { "url": "https://gemini-api-docs-mcp.dev", "type": "http" } } }`;
    const result = applyJsonServers(handFormatted, entries, { file: FILE });
    expect(result.changed).toBe(false);
    expect(result.text).toBe(handFormatted);
  });

  it("does not create a file or empty servers key when there is nothing to do", () => {
    const result = applyJsonServers(null, {}, { file: FILE });
    expect(result).toMatchObject({ changed: false, text: "" });
  });

  it("reports a same-name entry we do not own as a conflict and leaves it alone", () => {
    const existing = JSON.stringify({ mcpServers: { geminiDocs: { type: "http", url: "https://my-mirror.example/mcp" } } });
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE });
    expect(result.changed).toBe(false);
    expect(result.conflicts).toEqual([{ name: "geminiDocs", reason: "unowned-entry-exists" }]);
    expect(result.owned).toEqual({});
    expect(result.text).toBe(existing);
  });

  it("overwrites a foreign same-name entry only with force", () => {
    const existing = JSON.stringify({ mcpServers: { geminiDocs: { type: "http", url: "https://my-mirror.example/mcp" } } });
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE, force: true });
    expect(result.changed).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(servers(result.text).geminiDocs).toEqual({ type: "http", url: "https://gemini-api-docs-mcp.dev" });
  });

  it("updates an owned, unmodified entry when the registry value changes", () => {
    const oldEntry = { type: "http", url: "https://old.example/mcp" };
    const existing = JSON.stringify({ mcpServers: { geminiDocs: oldEntry } });
    const previous = { geminiDocs: sha256Hex(stableStringify(oldEntry)) };
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE, previous });
    expect(result.changed).toBe(true);
    expect(servers(result.text).geminiDocs).toEqual({ type: "http", url: "https://gemini-api-docs-mcp.dev" });
    expect(result.conflicts).toEqual([]);
  });

  it("refuses to overwrite an owned entry the user edited, and keeps its ownership record", () => {
    const written = { type: "http", url: "https://gemini-api-docs-mcp.dev" };
    const previous = { geminiDocs: sha256Hex(stableStringify(written)) };
    const edited = { type: "http", url: "https://gemini-api-docs-mcp.dev", headers: { "X-Team": "a" } };
    const existing = JSON.stringify({ mcpServers: { geminiDocs: edited } });
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE, previous });
    expect(result.changed).toBe(false);
    expect(result.conflicts).toEqual([{ name: "geminiDocs", reason: "owned-entry-modified" }]);
    expect(result.owned).toEqual(previous);
    expect(result.text).toBe(existing);
  });

  it("removes only owned entries when a provider is disabled", () => {
    const first = applyJsonServers(
      JSON.stringify({ mcpServers: { mine: { command: "node" } } }),
      mcp(["gemini-api", "claude-code"]),
      { file: FILE }
    );
    const second = applyJsonServers(first.text, mcp(["claude-code"]), { file: FILE, previous: first.owned });
    const names = Object.keys(servers(second.text));
    expect(names).toEqual(["mine", "claude-code-docs"]);
    expect(Object.keys(second.owned)).toEqual(["claude-code-docs"]);
  });

  it("keeps a previously-owned entry that the user edited when the provider is disabled", () => {
    const written = { type: "http", url: "https://gemini-api-docs-mcp.dev" };
    const previous = { geminiDocs: sha256Hex(stableStringify(written)) };
    const existing = JSON.stringify({ mcpServers: { geminiDocs: { type: "http", url: "https://custom.example" } } });
    const result = applyJsonServers(existing, {}, { file: FILE, previous });
    expect(result.changed).toBe(false);
    expect(result.conflicts).toEqual([{ name: "geminiDocs", reason: "owned-entry-modified" }]);
    expect(result.owned).toEqual(previous);
  });

  it("ignores ownership records for entries that are already gone", () => {
    const result = applyJsonServers(JSON.stringify({ mcpServers: {} }), {}, { file: FILE, previous: { geminiDocs: "abc" } });
    expect(result.changed).toBe(false);
    expect(result.owned).toEqual({});
  });

  it("aborts on malformed JSON without producing output", () => {
    expect(() => applyJsonServers("{ not json", mcp(["gemini-api"]), { file: FILE })).toThrow(DocsConfigError);
    expect(() => applyJsonServers("{ not json", mcp(["gemini-api"]), { file: FILE })).toThrow(/\.mcp\.json/);
  });

  it("aborts when the root or mcpServers has the wrong shape", () => {
    expect(() => applyJsonServers("[]", mcp(["gemini-api"]), { file: FILE })).toThrow(DocsConfigError);
    expect(() => applyJsonServers('{"mcpServers": []}', mcp(["gemini-api"]), { file: FILE })).toThrow(DocsConfigError);
    expect(() => applyJsonServers('{"mcpServers": "x"}', mcp(["gemini-api"]), { file: FILE })).toThrow(DocsConfigError);
  });

  it("treats an empty or BOM-prefixed file as valid", () => {
    expect(applyJsonServers("", mcp(["gemini-api"]), { file: FILE }).changed).toBe(true);
    expect(applyJsonServers("\uFEFF{}", mcp(["gemini-api"]), { file: FILE }).changed).toBe(true);
  });

  it("keeps CRLF line endings when the file already uses them", () => {
    const existing = '{\r\n  "mcpServers": {}\r\n}\r\n';
    const result = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE });
    expect(result.text).toContain("\r\n");
    expect(result.text.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("writes each harness's shape through applyHarnessTarget", () => {
    const [target] = resolveHarnessTargets(["antigravity-cli"]);
    const built = buildServerEntries(target.format, ["gemini-api"]).entries;
    const result = applyHarnessTarget(target, null, built);
    expect(servers(result.text).geminiDocs).toEqual({ serverUrl: "https://gemini-api-docs-mcp.dev" });
  });
});

describe("applyCodexToml", () => {
  const F = ".codex/config.toml";

  it("creates a marker block with one table per provider, sorted by name", () => {
    const result = applyCodexToml(null, codex(["gemini-api", "claude-code"]), { file: F });
    expect(result.changed).toBe(true);
    expect(result.text).toBe(
      [
        CODEX_BEGIN_MARKER,
        "[mcp_servers.claude-code-docs]",
        'url = "https://code.claude.com/docs/mcp"',
        "",
        "[mcp_servers.geminiDocs]",
        'url = "https://gemini-api-docs-mcp.dev"',
        CODEX_END_MARKER,
        "",
      ].join("\n")
    );
  });

  it("renders context7 with env_http_headers and no secret value", () => {
    const result = applyCodexToml(null, codex(["context7"]), { file: F });
    expect(result.text).toContain('env_http_headers = { CONTEXT7_API_KEY = "CONTEXT7_API_KEY" }');
  });

  it("leaves the rest of the file untouched and appends the block", () => {
    const existing = 'model = "gpt-5"\n\n[mcp_servers.mine]\ncommand = "node"\n';
    const result = applyCodexToml(existing, codex(["gemini-api"]), { file: F });
    expect(result.text.startsWith(existing.trimEnd())).toBe(true);
    expect(result.text).toContain("[mcp_servers.geminiDocs]");
    expect(result.text).toContain("[mcp_servers.mine]\ncommand = \"node\"");
  });

  it("is idempotent", () => {
    const first = applyCodexToml('model = "x"\n', codex(["gemini-api"]), { file: F });
    const second = applyCodexToml(first.text, codex(["gemini-api"]), { file: F, previous: first.owned });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("removes the whole block, and its blank-line padding, when every provider is disabled", () => {
    const base = 'model = "x"\n';
    const first = applyCodexToml(base, codex(["gemini-api"]), { file: F });
    const second = applyCodexToml(first.text, {}, { file: F, previous: first.owned });
    expect(second.changed).toBe(true);
    expect(second.text).toBe(base);
    expect(second.owned).toEqual({});
  });

  it("removes only the disabled provider's table", () => {
    const first = applyCodexToml(null, codex(["gemini-api", "claude-code"]), { file: F });
    const second = applyCodexToml(first.text, codex(["claude-code"]), { file: F, previous: first.owned });
    expect(second.text).toContain("[mcp_servers.claude-code-docs]");
    expect(second.text).not.toContain("geminiDocs");
  });

  it("will not duplicate a table the user defined outside the block", () => {
    const existing = '[mcp_servers.geminiDocs]\nurl = "https://my-mirror.example"\n';
    for (const force of [false, true]) {
      const result = applyCodexToml(existing, codex(["gemini-api"]), { file: F, force });
      expect(result.changed).toBe(false);
      expect(result.conflicts).toEqual([{ name: "geminiDocs", reason: "unowned-entry-exists" }]);
      expect(result.text).toBe(existing);
    }
  });

  it("keeps a hand-edited table inside the block and reports it", () => {
    const first = applyCodexToml(null, codex(["gemini-api", "claude-code"]), { file: F });
    const edited = first.text.replace('url = "https://gemini-api-docs-mcp.dev"', 'url = "https://gemini-api-docs-mcp.dev"\nstartup_timeout_sec = 30');
    const second = applyCodexToml(edited, codex(["claude-code"]), { file: F, previous: first.owned });
    expect(second.conflicts).toEqual([{ name: "geminiDocs", reason: "owned-entry-modified" }]);
    expect(second.text).toContain("startup_timeout_sec = 30");
  });

  it("aborts when a BEGIN marker has no END marker", () => {
    expect(() => applyCodexToml(`${CODEX_BEGIN_MARKER}\n[mcp_servers.x]\n`, codex(["gemini-api"]), { file: F })).toThrow(DocsConfigError);
  });

  it("keeps CRLF line endings", () => {
    const result = applyCodexToml('model = "x"\r\n', codex(["gemini-api"]), { file: F });
    expect(result.text.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

describe("adoption and header comments (review fixes)", () => {
  it("does not claim an identical entry the user already had, so disabling docs never deletes it", () => {
    const geminiEntry = mcp(["gemini-api"]).geminiDocs;
    const existing = JSON.stringify({ mcpServers: { geminiDocs: geminiEntry } }, null, 2) + "\n";
    const first = applyJsonServers(existing, mcp(["gemini-api"]), { file: FILE });
    expect(first.owned).toEqual({});
    const off = applyJsonServers(first.text, {}, { file: FILE, previous: first.owned });
    expect(servers(off.text).geminiDocs).toEqual(geminiEntry);
  });

  it("still owns an entry it wrote itself on a later run", () => {
    const first = applyJsonServers(null, mcp(["gemini-api"]), { file: FILE });
    const second = applyJsonServers(first.text, mcp(["gemini-api"]), { file: FILE, previous: first.owned });
    expect(second.owned).toEqual(first.owned);
  });

  it("treats a trailing comment on a managed table header as a user edit, not a silent overwrite", () => {
    const first = applyCodexToml(null, codex(["gemini-api"]), { file: "c.toml" });
    const edited = first.text.replace("[mcp_servers.geminiDocs]", "[mcp_servers.geminiDocs] # team note");
    const second = applyCodexToml(edited, codex(["gemini-api"]), { file: "c.toml", previous: first.owned });
    expect(second.conflicts).toEqual([{ name: "geminiDocs", reason: "owned-entry-modified" }]);
    expect(second.text).toContain("# team note");
    expect(second.text.match(/\[mcp_servers\.geminiDocs\]/g)).toHaveLength(1);
  });
});
