/**
 * Allowlisted documentation MCP providers (EPIC-AF-005).
 *
 * This table is the only source of endpoints the framework will ever write into
 * a harness config. User config can enable or disable entries by ID but can
 * never supply a URL, which keeps arbitrary remote servers out of agent context.
 */

export const DOCS_PROVIDER_IDS = [
  "gemini-api",
  "claude-code",
  "claude-platform",
  "context7",
] as const;

export type DocsProviderId = (typeof DOCS_PROVIDER_IDS)[number];

/** Coding-agent harnesses that can receive a docs MCP entry. */
export const DOCS_HARNESS_IDS = [
  "claude-code",
  "vscode",
  "antigravity-cli",
  "gemini-cli",
  "codex",
] as const;

export type DocsHarnessId = (typeof DOCS_HARNESS_IDS)[number];

export type DocsProviderAuth =
  | { readonly kind: "none" }
  /** Credential sent as an HTTP header, read from an environment variable. Never stored on disk. */
  | { readonly kind: "env-header"; readonly header: string; readonly envVar: string };

export interface DocsProvider {
  readonly id: DocsProviderId;
  /** Key used for the entry inside each harness's MCP config. */
  readonly serverName: string;
  readonly title: string;
  readonly url: string;
  readonly auth: DocsProviderAuth;
  /** Dependency names that switch this provider on when `autoDetect` is enabled. */
  readonly detect: {
    readonly npm: readonly string[];
    readonly python: readonly string[];
  };
  /** Harness that switches this provider on whenever that harness is enabled. */
  readonly enabledByHarness?: DocsHarnessId;
  /**
   * When set, the server is written only to these harnesses. It is useless to other agents, so
   * it is not added to their configs. Unset means every enabled harness gets it.
   */
  readonly onlyHarnesses?: readonly DocsHarnessId[];
}

const PROVIDERS: Record<DocsProviderId, DocsProvider> = {
  "gemini-api": {
    id: "gemini-api",
    serverName: "geminiDocs",
    title: "Gemini Docs MCP",
    url: "https://gemini-api-docs-mcp.dev",
    auth: { kind: "none" },
    detect: { npm: ["@google/genai"], python: ["google-genai"] },
  },
  "claude-code": {
    id: "claude-code",
    serverName: "claude-code-docs",
    title: "Claude Code Docs MCP",
    url: "https://code.claude.com/docs/mcp",
    auth: { kind: "none" },
    // The Agent SDK documentation is hosted with Claude Code, not on platform.claude.com.
    detect: { npm: ["@anthropic-ai/claude-agent-sdk"], python: ["claude-agent-sdk"] },
    enabledByHarness: "claude-code",
    onlyHarnesses: ["claude-code"],
  },
  "claude-platform": {
    id: "claude-platform",
    serverName: "claude-platform-docs",
    title: "Claude Platform Docs MCP",
    url: "https://platform.claude.com/docs/mcp",
    auth: { kind: "none" },
    detect: { npm: ["@anthropic-ai/sdk"], python: ["anthropic"] },
  },
  context7: {
    id: "context7",
    serverName: "context7",
    title: "Context7",
    url: "https://mcp.context7.com/mcp",
    auth: { kind: "env-header", header: "CONTEXT7_API_KEY", envVar: "CONTEXT7_API_KEY" },
    // Opt-in only: it needs a credential and covers third-party libraries, so it is never auto-enabled.
    detect: { npm: [], python: [] },
  },
};

for (const provider of Object.values(PROVIDERS)) {
  Object.freeze(provider.detect.npm);
  Object.freeze(provider.detect.python);
  Object.freeze(provider.detect);
  Object.freeze(provider.auth);
  if (provider.onlyHarnesses) Object.freeze(provider.onlyHarnesses);
  Object.freeze(provider);
}

export const DOCS_PROVIDERS: Readonly<Record<DocsProviderId, DocsProvider>> =
  Object.freeze(PROVIDERS);

/** True when `id` is written to at least one of `harnesses` (a provider with no scope goes to all). */
export function providerAppliesTo(id: DocsProviderId, harnesses: readonly DocsHarnessId[]): boolean {
  const scope = DOCS_PROVIDERS[id].onlyHarnesses;
  return scope === undefined || scope.some((harness) => harnesses.includes(harness));
}

export function getDocsProvider(id: DocsProviderId): DocsProvider {
  return DOCS_PROVIDERS[id];
}
