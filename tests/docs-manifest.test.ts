import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DocsConfigError,
  SYNC_MANIFEST_PATH,
  getMcpOwnership,
  parseSyncManifest,
  readSyncManifest,
  serializeSyncManifest,
  setMcpOwnership,
  writeSyncManifest,
} from "../src/index";

const tempDirs: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "af-manifest-"));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("sync manifest ownership", () => {
  it("treats a missing or empty manifest as version 1 with no ownership", () => {
    expect(parseSyncManifest(null)).toEqual({ version: 1 });
    expect(parseSyncManifest("  ")).toEqual({ version: 1 });
    expect(getMcpOwnership(parseSyncManifest(null))).toEqual({});
  });

  it("round-trips ownership with sorted, deterministic output", () => {
    const manifest = setMcpOwnership(parseSyncManifest(null), {
      ".mcp.json": { b: "2", a: "1" },
      ".codex/config.toml": { c: "3" },
    });
    expect(Object.keys((manifest["agent-framework"] as { mcp: object }).mcp)).toEqual([".codex/config.toml", ".mcp.json"]);
    const reparsed = parseSyncManifest(serializeSyncManifest(manifest));
    expect(getMcpOwnership(reparsed)).toEqual({ ".mcp.json": { a: "1", b: "2" }, ".codex/config.toml": { c: "3" } });
  });

  it("preserves sections owned by other packages and unknown keys", () => {
    const text = JSON.stringify({
      version: 1,
      codesentry: { managed: { "AGENTS.md": "abc" } },
      "agent-framework": { blocks: { "AGENTS.md": "def" } },
    });
    const updated = setMcpOwnership(parseSyncManifest(text), { ".mcp.json": { geminiDocs: "h" } });
    expect(updated.codesentry).toEqual({ managed: { "AGENTS.md": "abc" } });
    expect((updated["agent-framework"] as Record<string, unknown>).blocks).toEqual({ "AGENTS.md": "def" });
    expect(getMcpOwnership(updated)).toEqual({ ".mcp.json": { geminiDocs: "h" } });
  });

  it("drops empty files, and removes the mcp key and empty section when nothing is owned", () => {
    const owned = setMcpOwnership(parseSyncManifest(null), { ".mcp.json": { a: "1" } });
    const cleared = setMcpOwnership(owned, { ".mcp.json": {} });
    expect(cleared).toEqual({ version: 1 });
  });

  it("rejects malformed manifests with a DocsConfigError", () => {
    expect(() => parseSyncManifest("{ nope")).toThrow(DocsConfigError);
    expect(() => parseSyncManifest("[]")).toThrow(DocsConfigError);
    expect(() => getMcpOwnership(parseSyncManifest('{"agent-framework": []}'))).toThrow(DocsConfigError);
    expect(() => getMcpOwnership(parseSyncManifest('{"agent-framework": {"mcp": {".mcp.json": []}}}'))).toThrow(DocsConfigError);
    expect(() => getMcpOwnership(parseSyncManifest('{"agent-framework": {"mcp": {".mcp.json": {"a": 1}}}}'))).toThrow(DocsConfigError);
  });
});

describe("sync manifest file I/O", () => {
  it("does not create the manifest when there is nothing to record", () => {
    const cwd = makeDir();
    expect(writeSyncManifest(cwd, readSyncManifest(cwd))).toBe(false);
    expect(existsSync(join(cwd, SYNC_MANIFEST_PATH))).toBe(false);
  });

  it("creates .epicscrum/ and writes, then skips an unchanged rewrite", () => {
    const cwd = makeDir();
    const manifest = setMcpOwnership(readSyncManifest(cwd), { ".mcp.json": { geminiDocs: "h1" } });
    expect(writeSyncManifest(cwd, manifest)).toBe(true);
    expect(JSON.parse(readFileSync(join(cwd, SYNC_MANIFEST_PATH), "utf8"))).toEqual({
      version: 1,
      "agent-framework": { mcp: { ".mcp.json": { geminiDocs: "h1" } } },
    });
    expect(writeSyncManifest(cwd, readSyncManifest(cwd))).toBe(false);
  });

  it("aborts on an unreadable existing manifest instead of overwriting it", () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".epicscrum"));
    writeFileSync(join(cwd, SYNC_MANIFEST_PATH), "{ broken", "utf8");
    expect(() => readSyncManifest(cwd)).toThrow(DocsConfigError);
    expect(readFileSync(join(cwd, SYNC_MANIFEST_PATH), "utf8")).toBe("{ broken");
  });
});
