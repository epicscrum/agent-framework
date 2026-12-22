#!/usr/bin/env node
import { relative } from "node:path";
import { checkDocsEndpoints } from "./docs/check.js";
import { DOCS_HARNESS_IDS, DOCS_PROVIDER_IDS } from "./docs/providers.js";
import type { ProvisionReport } from "./docs/provision.js";
import {
  CommandError,
  addWaiver,
  claimExisting,
  createHandoff,
  currentActor,
  initProject,
  listWaivers,
  quickClaim,
  readinessAccept,
  readinessAnswer,
  readinessAsk,
  recordVerdict,
  syncProject,
  type ProfileReport,
} from "./commands.js";
import { ConfigError } from "./config.js";
import { ClaimError } from "./claims.js";
import { migrateRepo } from "./migrate.js";
import { TOPOLOGY_IDS, type TopologyId } from "./schemas.js";
import { TaskFileError } from "./tasks.js";
import { ValidateError, validateTask } from "./validate.js";

function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = args.find((arg) => arg.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}

/** Positional arguments: everything that is not a --flag. */
const positionals = (args: readonly string[]): string[] => args.filter((arg) => !arg.startsWith("--"));

function printDocsReport(report: ProvisionReport, showHints: boolean): void {
  for (const warning of report.warnings) console.warn(`⚠ ${warning}`);
  if (report.written.length > 0) console.log(`✅ Docs MCP config updated: ${report.written.join(", ")}`);
  if (showHints) for (const hint of report.hints) console.log(`ℹ ${hint}`);
}

function printProfile(report: ProfileReport, showHints: boolean): void {
  printDocsReport(report.docs, showHints);
  if (report.hooks) {
    for (const warning of report.hooks.warnings) console.warn(`⚠ ${warning}`);
    if (report.hooks.written.length > 0) console.log(`✅ Enforcement files updated: ${report.hooks.written.join(", ")}`);
    if (report.hooks.removed.length > 0) console.log(`✅ Enforcement files removed: ${report.hooks.removed.join(", ")}`);
    for (const hint of report.hooks.hints) console.log(`ℹ ${hint}`);
  }
}

const USAGE = `Usage: agent-framework <command> [options]
Topologies: ${TOPOLOGY_IDS.join(", ")}

Setup
  init|switch [topology]      Apply a topology preset
  sync                        Re-apply this repo's config to the files it manages
  migrate                     Upgrade a v1 config and a legacy .agents/DISPATCH.json to v2
    --force                   Overwrite docs MCP entries or enforcement files that were edited or are not ours
    --hooks | --no-hooks      Install (or remove) the Claude PreToolUse hook and git hooks   [init|switch]
    --gateguard-compat        Write GateGuard env into .claude/settings.json                   [init|switch]
    --harnesses=<a,b>         Enable live docs MCP servers for: ${DOCS_HARNESS_IDS.join(", ")}
    --providers=<a,b>         Always enable these providers (others are auto-detected): ${DOCS_PROVIDER_IDS.join(", ")}

Task lifecycle (set AGENT_FRAMEWORK_ACTOR to your agent id, or human:<id>)
  claim <taskId>              Acquire or renew the lease on a task packet
  claim --quick <files...>    Solo mode: open and claim a 1-2 file, low-risk task
  readiness <taskId> --accept | --ask="<question>" | --answer="<text>"
  handoff <taskId> --summary="<text>"
  verdict <taskId> --decision=COMPLETED|REVISE_REQUESTED|REJECTED|FAILED [--notes="<text>"] [--report=<file>]
  waiver add --epic=<id> [--task=<id>] --gate=<check> --reason="<text>" --scope="<text>" [--days=7]
  waiver list

Validation
  validate [--task=<id>] [--role=builder|reviewer|orchestrator] [--ci] [--json] [--online]`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "--help";
  const rest = args.slice(1);
  const cwd = process.cwd();
  const force = args.includes("--force");
  const actor = currentActor();

  if (cmd === "init" || cmd === "switch") {
    const requested = (positionals(rest)[0] as TopologyId | undefined) ?? "dual-agent-loop";
    if (!TOPOLOGY_IDS.includes(requested)) fail(`Unknown topology "${requested}". Valid: ${TOPOLOGY_IDS.join(", ")}`);
    const harnesses = flagValue(rest, "harnesses");
    const providers = flagValue(rest, "providers");
    const report = initProject({
      cwd,
      topology: requested,
      force,
      ...(harnesses === undefined ? {} : { harnesses }),
      ...(providers === undefined ? {} : { providers }),
      ...(rest.includes("--hooks") ? { hooks: true } : rest.includes("--no-hooks") ? { hooks: false } : {}),
      ...(rest.includes("--gateguard-compat") ? { gateguardCompat: true } : {}),
    });
    console.log(`✅ Configured @epicscrum/agent-framework (${requested})`);
    printProfile(report, cmd === "init");
    return;
  }

  if (cmd === "sync") {
    const report = syncProject({ cwd, force });
    console.log("✅ Synced @epicscrum/agent-framework");
    printProfile(report, false);
    return;
  }

  if (cmd === "migrate") {
    const report = migrateRepo({ cwd, force });
    for (const note of report.notes) console.log(`ℹ ${note}`);
    if (report.configMigrated) console.log(`✅ ${"agent-framework.config.json"} upgraded to v2`);
    if (report.packetWritten) console.log(`✅ Wrote ${report.packetWritten}. Review it, then commit it.`);
    return;
  }

  if (cmd === "claim") {
    if (rest.includes("--quick")) {
      const files = positionals(rest);
      const result = quickClaim({ cwd, files, actor });
      console.log(`✅ ${result.packet.task_id} claimed (solo) by ${result.claim.claimed_by}; lease until ${result.claim.lease_expires_at}`);
      console.log(`   Packet: .agents/a2a/tasks/${result.packet.task_id}.json (commit it with your change)`);
      return;
    }
    const taskId = positionals(rest)[0];
    if (!taskId) fail("claim needs a <taskId> or --quick <files...>");
    const result = claimExisting({ cwd, taskId, actor });
    console.log(`✅ ${taskId} ${result.action.replace(/_/g, " ")}; lease until ${result.claim.lease_expires_at}`);
    return;
  }

  if (cmd === "readiness") {
    const taskId = positionals(rest)[0];
    if (!taskId) fail("readiness needs a <taskId>");
    const ask = flagValue(rest, "ask");
    const answer = flagValue(rest, "answer");
    if (ask !== undefined) {
      readinessAsk({ cwd, taskId, actor, question: ask });
      console.log(`✅ ${taskId} is INPUT_REQUIRED. The orchestrator must answer before it can be claimed.`);
    } else if (answer !== undefined) {
      readinessAnswer({ cwd, taskId, actor, answer });
      console.log(`✅ ${taskId} is SUBMITTED again.`);
    } else if (rest.includes("--accept")) {
      readinessAccept({ cwd, taskId, actor });
      console.log(`✅ Readiness accepted for ${taskId}. Run \`claim ${taskId}\` to start.`);
    } else {
      fail('readiness needs --accept, --ask="<question>" or --answer="<text>"');
    }
    return;
  }

  if (cmd === "handoff") {
    const taskId = positionals(rest)[0];
    const summary = flagValue(rest, "summary");
    if (!taskId || !summary) fail('handoff needs <taskId> and --summary="<text>"');
    const result = createHandoff({ cwd, taskId, actor, summary });
    console.log(`✅ ${taskId} is READY_FOR_AUDIT at ${result.head.slice(0, 8)}. Commit ${relative(cwd, result.path).split("\\").join("/")}.`);
    return;
  }

  if (cmd === "verdict") {
    const taskId = positionals(rest)[0];
    const decision = flagValue(rest, "decision");
    if (!taskId || !decision) fail("verdict needs <taskId> and --decision=<COMPLETED|REVISE_REQUESTED|REJECTED|FAILED>");
    const report = flagValue(rest, "report");
    const result = recordVerdict({
      cwd,
      taskId,
      actor,
      decision,
      notes: flagValue(rest, "notes") ?? "",
      ...(report === undefined ? {} : { reportFile: report }),
    });
    console.log(`✅ ${taskId}: ${result.verdict.decision}. Commit ${relative(cwd, result.path).split("\\").join("/")}.`);
    return;
  }

  if (cmd === "waiver") {
    const sub = positionals(rest)[0];
    if (sub === "list") {
      const waivers = listWaivers(cwd);
      for (const waiver of waivers.valid) console.log(`${waiver.waiver_id}  ${waiver.gate_name}  ${waiver.task_id ?? waiver.epic_id}  until ${waiver.expires_at}  by ${waiver.approved_by}`);
      for (const bad of waivers.invalid) console.log(`⚠ line ${bad.line}: ${bad.problem}`);
      if (waivers.valid.length === 0 && waivers.invalid.length === 0) console.log("No waivers.");
      return;
    }
    if (sub === "add") {
      const epicId = flagValue(rest, "epic");
      const gate = flagValue(rest, "gate");
      const reason = flagValue(rest, "reason");
      const scope = flagValue(rest, "scope");
      if (!epicId || !gate || !reason || !scope) fail('waiver add needs --epic, --gate, --reason and --scope. Example: waiver add --epic=EPIC-1 --gate=test --reason="..." --scope="..."');
      const task = flagValue(rest, "task");
      const waiver = addWaiver({ cwd, actor, epicId, gate, reason, scope, days: Number(flagValue(rest, "days") ?? "7"), ...(task === undefined ? {} : { taskId: task }) });
      console.log(`✅ ${waiver.waiver_id} recorded until ${waiver.expires_at}. Commit .agents/a2a/waivers.jsonl; CODEOWNERS should require your review.`);
      return;
    }
    fail("waiver needs a subcommand: add | list");
  }

  if (cmd === "validate") {
    const roleFlag = flagValue(rest, "role");
    if (roleFlag !== undefined && !["builder", "reviewer", "orchestrator"].includes(roleFlag)) fail("--role must be builder, reviewer or orchestrator");
    const task = flagValue(rest, "task");
    const outcome = validateTask({
      cwd,
      ci: rest.includes("--ci"),
      actor,
      ...(task === undefined ? {} : { taskId: task }),
      ...(roleFlag === undefined ? {} : { role: roleFlag as "builder" | "reviewer" | "orchestrator" }),
    });
    const online = rest.includes("--online") ? await checkDocsEndpoints(cwd) : [];
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ ...outcome.report, online }, null, 2));
    } else {
      for (const item of outcome.report.checks) {
        const mark = item.status === "passed" || item.status === "waived" ? "✔" : item.status === "failed" ? "✖" : "–";
        console.log(`${mark} [${item.id}] ${item.status}: ${item.details}`);
      }
      for (const item of online) console.log(`${item.ok ? "✔" : "✖"} [${item.name}] ${item.details}`);
      for (const note of outcome.notes) console.log(`ℹ ${note}`);
      console.log(`${outcome.report.ok ? "✅ passed" : "✖ failed"} — ${outcome.report.task_id} at ${outcome.report.head_sha.slice(0, 8)} as ${outcome.report.produced_by.role}; report ${outcome.report.report_hash.slice(0, 12)}`);
    }
    process.exit(outcome.report.ok && online.every((item) => item.ok) ? 0 : 1);
  }

  console.log(USAGE);
}

main().catch((error: unknown) => {
  if (
    error instanceof CommandError ||
    error instanceof ConfigError ||
    error instanceof ClaimError ||
    error instanceof TaskFileError ||
    error instanceof ValidateError
  ) {
    fail(error.message);
  }
  if (error instanceof Error) fail(error.message);
  throw error;
});
