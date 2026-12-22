#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkDocsEndpoints } from "./docs/check.js";
import { provisionDocs, type ProvisionReport } from "./docs/provision.js";
import { DOCS_HARNESS_IDS, DOCS_PROVIDER_IDS } from "./docs/providers.js";
import { syncManagedBlockFile } from "./managed-block.js";
import {
  AgentFrameworkConfigSchema,
  DocsConfigSchema,
  TOPOLOGY_IDS,
  TOPOLOGY_PRESETS,
  type AgentFrameworkConfig,
  type DocsConfig,
  type TopologyId,
} from "./schemas.js";
import { validateBinaryLoop } from "./validator.js";

const PACKAGE_NAME = "@epicscrum/agent-framework";
const CONFIG_FILE = "agent-framework.config.json";

/**
 * Reads the version from this package's own package.json so managed-block headers stay accurate.
 * Walks up from the running script instead of using `import.meta`, which the CJS build cannot compile.
 */
function findPackageVersion(): string {
  try {
    let dir = dirname(realpathSync(process.argv[1] ?? ""));
    for (let depth = 0; depth < 6; depth++) {
      const manifest = resolve(dir, "package.json");
      if (existsSync(manifest)) {
        const json = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown; version?: unknown };
        if (json.name === PACKAGE_NAME && typeof json.version === "string") return json.version;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Fall through to the placeholder below.
  }
  return "0.0.0";
}

const VERSION = findPackageVersion();

function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = args.find((arg) => arg.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}

const splitList = (value: string): string[] =>
  value.split(",").map((item) => item.trim()).filter(Boolean);

function readExistingConfig(cwd: string): AgentFrameworkConfig | undefined {
  const path = resolve(cwd, CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  try {
    return AgentFrameworkConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw new Error(
      `${CONFIG_FILE} is invalid or still in the v1 format (${(error as Error).message.split("\n")[0]}). Fix it, delete it, or upgrade a v1 file with \`agent-framework migrate\` once it is available.`
    );
  }
}

/** `--harnesses` / `--providers` replace the matching list in the existing `docs` section; with neither flag it is kept as is. */
function resolveDocs(existing: DocsConfig | undefined, args: readonly string[]): DocsConfig | undefined {
  const harnesses = flagValue(args, "harnesses");
  const providers = flagValue(args, "providers");
  if (harnesses === undefined && providers === undefined) return existing;

  const parsed = DocsConfigSchema.safeParse({
    ...(existing ?? {}),
    ...(harnesses !== undefined ? { harnesses: splitList(harnesses) } : {}),
    ...(providers !== undefined ? { providers: splitList(providers) } : {}),
  });
  if (!parsed.success) {
    fail(
      `Invalid --harnesses/--providers (${parsed.error.issues[0]?.message ?? "unknown value"}).\n` +
        `  Harnesses: ${DOCS_HARNESS_IDS.join(", ")}\n  Providers: ${DOCS_PROVIDER_IDS.join(", ")}`
    );
  }
  return parsed.data;
}

function writeTopologyProfile(
  cwd: string,
  topology: TopologyId,
  docs: DocsConfig | undefined,
  force: boolean
): ProvisionReport {
  // Provision first: it plans every file before writing, so a malformed MCP config aborts the run cleanly.
  const report = provisionDocs({ cwd, docs, version: VERSION, force });

  const preset = TOPOLOGY_PRESETS[topology];
  const config = docs ? { ...preset, docs } : preset;
  writeFileSync(resolve(cwd, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n", "utf8");

  const managedDir = resolve(cwd, ".agents", "managed", "agent-framework");
  mkdirSync(managedDir, { recursive: true });
  const workflowDoc = [
    `# @epicscrum/agent-framework — Active Topology: \`${topology}\``,
    "",
    `- **Orchestrator:** ${preset.roles.orchestrator}`,
    `- **Builder:** ${preset.roles.builder}`,
    `- **Reviewer:** ${preset.roles.reviewer}`,
    `- **Releaser:** ${preset.roles.releaser}`,
    `- **Max mode:** ${preset.max_mode}`,
    `- **Protected branches:** ${preset.protected_branches.join(", ")}`,
  ].join("\n");
  writeFileSync(resolve(managedDir, "workflow.md"), workflowDoc + "\n", "utf8");

  syncManagedBlockFile(resolve(cwd, "AGENTS.md"), PACKAGE_NAME, VERSION, [
    `- **Workflow Topology:** \`${topology}\` — see \`.agents/managed/agent-framework/workflow.md\`.`,
    ...report.agentsLines,
  ]);
  return report;
}

function printDocsReport(report: ProvisionReport, showHints: boolean): void {
  for (const warning of report.warnings) console.warn(`⚠ ${warning}`);
  if (report.written.length > 0) console.log(`✅ Docs MCP config updated: ${report.written.join(", ")}`);
  if (showHints) for (const hint of report.hints) console.log(`ℹ ${hint}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "--help";
  const cwd = process.cwd();
  const force = args.includes("--force");

  if (cmd === "init" || cmd === "switch") {
    const requested = (args.slice(1).find((a) => !a.startsWith("--")) as TopologyId | undefined) ?? "dual-agent-loop";
    if (!TOPOLOGY_IDS.includes(requested)) {
      console.error(`Unknown topology "${requested}". Valid: ${TOPOLOGY_IDS.join(", ")}`);
      process.exit(1);
    }
    const docs = resolveDocs(readExistingConfig(cwd)?.docs, args);
    const report = writeTopologyProfile(cwd, requested, docs, force);
    console.log(`✅ Configured @epicscrum/agent-framework (${requested})`);
    printDocsReport(report, cmd === "init");
    return;
  }

  if (cmd === "sync") {
    if (!existsSync(resolve(cwd, CONFIG_FILE))) {
      console.error(`Missing ${CONFIG_FILE} — run \`npx @epicscrum/agent-framework init\` first.`);
      process.exit(1);
    }
    const config = readExistingConfig(cwd) as AgentFrameworkConfig;
    const report = writeTopologyProfile(cwd, config.topology, config.docs, force);
    console.log(`✅ Synced @epicscrum/agent-framework (${config.topology})`);
    printDocsReport(report, false);
    return;
  }

  if (cmd === "validate") {
    const loopFlag = args.find((a) => a.startsWith("--loop="))?.split("=")[1];
    const loop = loopFlag === "2" ? 2 : 1;
    const report = validateBinaryLoop({ cwd, loop });
    const online = args.includes("--online") ? await checkDocsEndpoints(cwd) : [];
    const checks = [...report.checks, ...online];
    for (const check of checks) {
      console.log(`${check.ok ? "✔" : "✖"} [${check.name}] ${check.details}`);
    }
    process.exit(checks.every((c) => c.ok) ? 0 : 1);
  }

  console.log(`Usage: agent-framework <init|switch|sync|validate> [options]
Topologies: ${TOPOLOGY_IDS.join(", ")}

init|switch|sync options:
  --force                    Overwrite docs MCP entries that were edited or are not ours
validate options:
  --loop=1|2                 Which binary loop to run (default 1)
  --online                   Also confirm each enabled docs MCP endpoint is reachable (never fails when offline)
init|switch options:
  --harnesses=<a,b>          Enable live docs MCP servers for: ${DOCS_HARNESS_IDS.join(", ")}
  --providers=<a,b>          Always enable these providers (others are auto-detected): ${DOCS_PROVIDER_IDS.join(", ")}`);
}

main().catch((error: unknown) => {
  if (error instanceof Error) fail(error.message);
  throw error;
});
