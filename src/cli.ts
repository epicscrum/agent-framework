#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { syncManagedBlockFile } from "./managed-block.js";
import {
  AgentFrameworkConfigSchema,
  TOPOLOGY_IDS,
  TOPOLOGY_PRESETS,
  type TopologyId,
} from "./schemas.js";
import { validateBinaryLoop } from "./validator.js";

const VERSION = "1.0.0";

function writeTopologyProfile(cwd: string, topology: TopologyId): void {
  const preset = TOPOLOGY_PRESETS[topology];
  const configPath = resolve(cwd, "agent-framework.config.json");
  writeFileSync(configPath, JSON.stringify(preset, null, 2) + "\n", "utf8");

  const managedDir = resolve(cwd, ".agents", "managed", "agent-framework");
  mkdirSync(managedDir, { recursive: true });
  const workflowDoc = [
    `# @epicscrum/agent-framework — Active Topology: \`${topology}\``,
    "",
    `- **Architect:** ${preset.roles.architect}`,
    `- **Builder:** ${preset.roles.builder}`,
    `- **Verifier:** ${preset.roles.verifier}`,
    `- **Release:** ${preset.roles.release}`,
    `- **Concurrency:** ${preset.concurrency.mode} (max_parallel_builders=${preset.concurrency.max_parallel_builders})`,
    `- **Human Gate:** ${preset.human_gate}`,
  ].join("\n");
  writeFileSync(resolve(managedDir, "workflow.md"), workflowDoc + "\n", "utf8");

  syncManagedBlockFile(resolve(cwd, "AGENTS.md"), "@epicscrum/agent-framework", VERSION, [
    `- **Workflow Topology:** \`${topology}\` — see \`.agents/managed/agent-framework/workflow.md\`.`,
  ]);
}

function main(): void {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "--help";
  const cwd = process.cwd();

  if (cmd === "init" || cmd === "switch") {
    const requested = (args[1] as TopologyId | undefined) ?? "dual-agent-loop";
    if (!TOPOLOGY_IDS.includes(requested)) {
      console.error(`Unknown topology "${requested}". Valid: ${TOPOLOGY_IDS.join(", ")}`);
      process.exit(1);
    }
    writeTopologyProfile(cwd, requested);
    console.log(`✅ Configured @epicscrum/agent-framework (${requested})`);
    return;
  }

  if (cmd === "sync") {
    const configPath = resolve(cwd, "agent-framework.config.json");
    if (!existsSync(configPath)) {
      console.error("Missing agent-framework.config.json — run `npx @epicscrum/agent-framework init` first.");
      process.exit(1);
    }
    const config = AgentFrameworkConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
    writeTopologyProfile(cwd, config.topology);
    console.log(`✅ Synced @epicscrum/agent-framework (${config.topology})`);
    return;
  }

  if (cmd === "validate") {
    const loopFlag = args.find((a) => a.startsWith("--loop="))?.split("=")[1];
    const loop = loopFlag === "2" ? 2 : 1;
    const report = validateBinaryLoop({ cwd, loop });
    for (const check of report.checks) {
      console.log(`${check.ok ? "✔" : "✖"} [${check.name}] ${check.details}`);
    }
    process.exit(report.ok ? 0 : 1);
  }

  console.log(`Usage: agent-framework <init|switch|sync|validate> [options]
Topologies: ${TOPOLOGY_IDS.join(", ")}`);
}

main();
