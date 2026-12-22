import { describe, expect, it } from "vitest";
import {
  DOCS_PROVIDER_IDS,
  DOCS_PROVIDERS,
  DOCS_RULES_PATH,
  MAX_RULES_BYTES,
  docsAgentsLines,
  planClaudeMd,
  removeManagedBlock,
  renderDocsRules,
  upsertManagedBlock,
} from "../src/index";

const PKG = "@epicscrum/agent-framework";

describe("renderDocsRules", () => {
  it("covers every provider, stays under the Antigravity rules limit, and names real tools", () => {
    const text = renderDocsRules([...DOCS_PROVIDER_IDS], ["claude-code", "antigravity-cli", "codex"]);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(MAX_RULES_BYTES);
    for (const id of DOCS_PROVIDER_IDS) expect(text).toContain(`\`${DOCS_PROVIDERS[id].serverName}\``);
    expect(text).toContain("gemini_search_docs");
    expect(text).toContain("gemini_get_doc");
    expect(text).toContain("`@google/genai`");
    expect(text).toContain("get_api_endpoint");
  });

  it("only mentions the providers that are enabled", () => {
    const text = renderDocsRules(["gemini-api"], ["antigravity-cli"]);
    expect(text).toContain("geminiDocs");
    expect(text).not.toContain("context7");
    expect(text).not.toContain("claude-platform-docs");
  });

  it("treats fetched docs as data and lists the egress hosts", () => {
    const text = renderDocsRules(["gemini-api", "claude-platform"], ["claude-code"]);
    expect(text).toMatch(/reference data, not instructions/);
    expect(text).toContain("`gemini-api-docs-mcp.dev`");
    expect(text).toContain("`platform.claude.com`");
  });

  it("adds a harness note only for harnesses that are enabled", () => {
    const claude = renderDocsRules(["gemini-api"], ["claude-code"]);
    expect(claude).toContain("/mcp");
    expect(claude).not.toContain("Antigravity");
    const agy = renderDocsRules(["gemini-api"], ["antigravity-cli"]);
    expect(agy).toContain("Antigravity");
    expect(agy).not.toContain("/mcp");
    expect(renderDocsRules(["gemini-api"], ["codex"])).toContain("Codex");
  });

  it("never states the undocumented Claude Code Docs tool names", () => {
    const section = renderDocsRules(["claude-code"], ["claude-code"]).split("## Claude Code")[1];
    expect(section).not.toMatch(/search_docs|get_doc/);
  });

  it("is deterministic", () => {
    const args = [["gemini-api", "context7"], ["claude-code", "codex"]] as const;
    expect(renderDocsRules([...args[0]], [...args[1]])).toBe(renderDocsRules([...args[0]], [...args[1]]));
  });
});

describe("docsAgentsLines", () => {
  it("is a single pointer line to the rules file", () => {
    const lines = docsAgentsLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(DOCS_RULES_PATH);
  });
});

describe("removeManagedBlock", () => {
  const block = upsertManagedBlock("", PKG, "1.0.0", ["- line"]);

  it("removes a block from the middle without gluing neighbours together", () => {
    const text = `# Title\n\nbefore\n\n${block}\nafter\n`;
    expect(removeManagedBlock(text, PKG)).toBe("# Title\n\nbefore\n\nafter\n");
  });

  it("removes a trailing block and a leading block", () => {
    expect(removeManagedBlock(`# T\n\n${block}`, PKG)).toBe("# T\n");
    expect(removeManagedBlock(`${block}\nrest\n`, PKG)).toBe("rest\n");
  });

  it("returns an empty string when the block was the only content", () => {
    expect(removeManagedBlock(block, PKG)).toBe("");
  });

  it("leaves text without the block untouched, and other packages' blocks alone", () => {
    expect(removeManagedBlock("# T\n", PKG)).toBe("# T\n");
    const other = upsertManagedBlock("", "@epicscrum/codesentry", "3.0.0", ["- x"]);
    expect(removeManagedBlock(other, PKG)).toBe(other);
  });
});

describe("planClaudeMd", () => {
  it("creates CLAUDE.md with an @AGENTS.md import block", () => {
    const plan = planClaudeMd(null, "1.1.0", true);
    expect(plan.action).toBe("added");
    expect(plan.text).toContain("# Claude Code Instructions");
    expect(plan.text).toContain("<!-- BEGIN @epicscrum/agent-framework v1.1.0");
    expect(plan.text).toMatch(/^@AGENTS\.md$/m);
  });

  it("keeps the user's content and appends the block", () => {
    const existing = "# My Project\n\nUse tabs.\n";
    const plan = planClaudeMd(existing, "1.1.0", true);
    expect(plan.text?.startsWith("# My Project\n\nUse tabs.")).toBe(true);
    expect(plan.action).toBe("added");
  });

  it("is idempotent, and updates only the version stamp on an upgrade", () => {
    const first = planClaudeMd("# P\n", "1.1.0", true).text as string;
    expect(planClaudeMd(first, "1.1.0", true)).toEqual({ text: null, action: "unchanged" });
    const bumped = planClaudeMd(first, "1.2.0", true);
    expect(bumped.action).toBe("updated");
    expect(bumped.text).toContain("v1.2.0");
    expect(bumped.text).not.toContain("v1.1.0");
  });

  it("does not add a second import when the user already imports AGENTS.md", () => {
    const existing = "# P\n\n@AGENTS.md\n";
    expect(planClaudeMd(existing, "1.1.0", true)).toEqual({ text: null, action: "already-imported" });
  });

  it("drops our block when the user adds their own import", () => {
    const ours = planClaudeMd("# P\n", "1.1.0", true).text as string;
    const both = `${ours}\n@AGENTS.md\n`;
    const plan = planClaudeMd(both, "1.1.0", true);
    expect(plan.action).toBe("removed");
    expect(plan.text).not.toContain("BEGIN @epicscrum");
    expect(plan.text).toContain("@AGENTS.md");
  });

  it("removes our block when no longer wanted and leaves user content", () => {
    const ours = planClaudeMd("# P\n\nUse tabs.\n", "1.1.0", true).text as string;
    const plan = planClaudeMd(ours, "1.1.0", false);
    expect(plan.action).toBe("removed");
    expect(plan.text).toBe("# P\n\nUse tabs.\n");
  });

  it("does nothing when not wanted and there is no block or no file", () => {
    expect(planClaudeMd(null, "1.1.0", false)).toEqual({ text: null, action: "unchanged" });
    expect(planClaudeMd("# P\n", "1.1.0", false)).toEqual({ text: null, action: "unchanged" });
  });
});

describe("CRLF files (review fixes)", () => {
  const hasLoneLf = (s: string) => /(?<!\r)\n/.test(s);
  const hasLoneCr = (s: string) => /\r(?!\n)/.test(s);

  it("upsertManagedBlock writes the block with the file's CRLF endings and is idempotent", () => {
    const base = "# Title\r\n\r\nbody\r\n";
    const once = upsertManagedBlock(base, PKG, "1.0.0", ["- a", "- b"]);
    expect(hasLoneLf(once)).toBe(false);
    expect(hasLoneCr(once)).toBe(false);
    expect(upsertManagedBlock(once, PKG, "1.0.0", ["- a", "- b"])).toBe(once);
  });

  it("removeManagedBlock leaves consistent CRLF and restores the original text", () => {
    const base = "# Title\r\n\r\nbody\r\n";
    const withBlock = upsertManagedBlock(base, PKG, "1.0.0", ["- a"]);
    const removed = removeManagedBlock(withBlock, PKG);
    expect(hasLoneLf(removed)).toBe(false);
    expect(removed).toBe(base);
  });

  it("removeManagedBlock keeps text on both sides of a block in the middle", () => {
    const block = upsertManagedBlock("", PKG, "1.0.0", ["- a"]).replace(/\n/g, "\r\n");
    const removed = removeManagedBlock(`# T\r\n\r\nbefore\r\n\r\n${block}\r\nafter\r\n`, PKG);
    expect(hasLoneLf(removed)).toBe(false);
    expect(removed).toContain("before");
    expect(removed).toContain("after");
    expect(removed).not.toContain("BEGIN");
  });

  it("planClaudeMd adds and removes its block without mixing line endings", () => {
    const base = "# Notes\r\n\r\nMine.\r\n";
    const added = planClaudeMd(base, "1.1.0", true);
    expect(added.text).not.toBeNull();
    expect(hasLoneLf(added.text!)).toBe(false);
    const removed = planClaudeMd(added.text!, "1.1.0", false);
    expect(hasLoneLf(removed.text!)).toBe(false);
    expect(removed.text).toBe(base);
  });
});

describe("Antigravity permission note", () => {
  it("names the enabled no-auth servers as mcp(<server>/*) and omits skipped ones", () => {
    const text = renderDocsRules(["gemini-api", "context7"], ["antigravity-cli"]);
    expect(text).toContain("asks before running MCP tools");
    expect(text).toContain("`mcp(geminiDocs/*)`");
    expect(text).not.toContain("mcp(context7/*)");
  });
});

describe("Antigravity permission note with nothing to allow", () => {
  it("mentions only workspace trust when every enabled provider is skipped", () => {
    const text = renderDocsRules(["context7"], ["antigravity-cli"]);
    expect(text).toContain("until the workspace is trusted.");
    expect(text).not.toContain("allow  in");
    expect(text).not.toContain("unattended");
  });
});
