import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AgentFrameworkConfigSchema, type DocsConfig } from "../schemas.js";
import type { GateCheckResult } from "../validator.js";
import { readProjectDependencies, resolveDocsProviders } from "./detect.js";
import { DocsConfigError } from "./errors.js";
import { getMcpOwnership, readSyncManifest } from "./manifest.js";
import { planDocsProvision } from "./provision.js";
import { DOCS_PROVIDERS } from "./providers.js";

const CHECK_NAME = "docs_mcp";
const SYNC_HINT = "Run `npx @epicscrum/agent-framework sync`.";
const CONFIG_FILE = "agent-framework.config.json";

/** The `docs` section of the repo's config, or `undefined` when absent or when the config cannot be read. */
function readDocsConfig(cwd: string): DocsConfig | undefined {
  const path = resolve(cwd, CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  try {
    return AgentFrameworkConfigSchema.parse(JSON.parse(readFileSync(path, "utf8"))).docs;
  } catch {
    return undefined; // An invalid config is reported by `sync`; it is not this check's concern.
  }
}

/**
 * Offline gate: every enabled provider × harness entry is present and matches the registry, the rules
 * file exists, and Claude Code can reach it through CLAUDE.md. Returns `null` for repos that never opted
 * in, so existing gates are unchanged for them.
 */
export function checkDocsMcp(cwd: string): GateCheckResult | null {
  const docs = readDocsConfig(cwd);

  try {
    const owned = getMcpOwnership(readSyncManifest(cwd));
    const hasOwned = Object.values(owned).some((names) => Object.keys(names).length > 0);
    if (!docs && !hasOwned) return null;

    // The version only stamps managed-block headers, which this check ignores.
    const plan = planDocsProvision({ cwd, docs, version: "0.0.0" });
    const drift: string[] = [];

    for (const { target, result } of plan.writes) {
      for (const name of result.updated) drift.push(`${target.file}: "${name}" is missing or out of date`);
      for (const name of result.removed) drift.push(`${target.file}: "${name}" is no longer enabled`);
      for (const conflict of result.conflicts) {
        drift.push(`${target.file}: "${conflict.name}" was edited or is not managed by agent-framework`);
      }
    }
    if (plan.rulesDiffer) {
      drift.push(plan.rulesText === null ? "docs-mcp.md is stale" : "docs-mcp.md is missing or out of date");
    }
    if (plan.claude.action === "added") drift.push("CLAUDE.md does not import @AGENTS.md");
    if (plan.claude.action === "removed") drift.push("CLAUDE.md has a stale agent-framework import");

    if (drift.length > 0) {
      return { name: CHECK_NAME, ok: false, details: `Drift: ${drift.join("; ")}. ${SYNC_HINT}` };
    }

    const entries = Object.values(plan.nextOwnership).reduce((sum, names) => sum + Object.keys(names).length, 0);
    const files = Object.values(plan.nextOwnership).filter((names) => Object.keys(names).length > 0).length;
    return {
      name: CHECK_NAME,
      ok: true,
      details: plan.active
        ? `${entries} docs MCP entr${entries === 1 ? "y" : "ies"} in sync across ${files} file${files === 1 ? "" : "s"}`
        : "no docs MCP servers enabled",
    };
  } catch (error) {
    if (error instanceof DocsConfigError) return { name: CHECK_NAME, ok: false, details: error.message };
    throw error;
  }
}

export interface EndpointCheckOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Optional online gate (`validate --online`). Confirms each enabled endpoint answers. It only fails on
 * 404/410, which means the endpoint has moved. Network errors, timeouts and 5xx are reported as skipped so
 * offline CI never fails. No credential is ever sent: this probes reachability, not access.
 */
export async function checkDocsEndpoints(
  cwd: string,
  options: EndpointCheckOptions = {}
): Promise<GateCheckResult[]> {
  const { fetchImpl = fetch, timeoutMs = 5000, env = process.env } = options;
  const docs = readDocsConfig(cwd);
  if (!docs || docs.harnesses.length === 0) return [];

  const results: GateCheckResult[] = [];
  for (const id of resolveDocsProviders(docs, readProjectDependencies(cwd))) {
    const provider = DOCS_PROVIDERS[id];
    const name = `${CHECK_NAME}_online:${provider.serverName}`;

    if (provider.auth.kind === "env-header" && !env[provider.auth.envVar]) {
      results.push({ name, ok: true, details: `SKIPPED: ${provider.auth.envVar} is not set` });
      continue;
    }

    try {
      const response = await fetchImpl(provider.url, {
        method: "GET",
        headers: { accept: "application/json, text/event-stream" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 404 || response.status === 410) {
        results.push({ name, ok: false, details: `${provider.url} returned HTTP ${response.status}: the endpoint has moved or been removed` });
      } else if (response.status >= 500) {
        results.push({ name, ok: true, details: `SKIPPED: ${provider.url} returned HTTP ${response.status}` });
      } else {
        // MCP endpoints often answer a plain GET with 405; any non-5xx reply proves the host is serving.
        results.push({ name, ok: true, details: `${provider.url} reachable (HTTP ${response.status})` });
      }
    } catch (error) {
      results.push({ name, ok: true, details: `SKIPPED: could not reach ${provider.url} (${(error as Error).message})` });
    }
  }
  return results;
}
