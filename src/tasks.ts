import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gitOrNull } from "./scope.js";
import {
  HandoffArtifactSchema,
  ReviewVerdictSchema,
  TaskIdSchema,
  TaskPacketSchema,
  WaiverRecordSchema,
  type HandoffArtifact,
  type ReviewVerdict,
  type TaskPacket,
  type WaiverRecord,
} from "./schemas.js";

export const A2A_DIR = ".agents/a2a";
export const TASKS_DIR = `${A2A_DIR}/tasks`;
export const WAIVERS_FILE = `${A2A_DIR}/waivers.jsonl`;

export class TaskFileError extends Error {
  override readonly name = "TaskFileError";
}

function safeId(taskId: string): string {
  const parsed = TaskIdSchema.safeParse(taskId);
  if (!parsed.success) throw new TaskFileError(`invalid task id "${taskId}"`);
  return parsed.data;
}

export const packetRelPath = (taskId: string): string => `${TASKS_DIR}/${safeId(taskId)}.json`;
export const artifactsRelDir = (taskId: string): string => `${A2A_DIR}/artifacts/${safeId(taskId)}`;
export const handoffRelPath = (taskId: string): string => `${artifactsRelDir(taskId)}/handoff.json`;
export const verdictRelPath = (taskId: string): string => `${artifactsRelDir(taskId)}/verdict.json`;

/** The only paths a task's own build may touch under .agents/a2a. Excluded from the blast-radius count. */
export const ownFileGlobs = (taskId: string): string[] => [packetRelPath(taskId), `${artifactsRelDir(taskId)}/**`];

const writeJson = (cwd: string, rel: string, value: unknown): string => {
  const path = resolve(cwd, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return path;
};

function readJson(cwd: string, rel: string): unknown | null {
  const path = resolve(cwd, rel);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new TaskFileError(`${rel} is not valid JSON (${(error as Error).message})`);
  }
}

const firstIssue = (error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}` : "invalid";
};

export function parsePacket(raw: unknown, source = "task packet"): TaskPacket {
  const parsed = TaskPacketSchema.safeParse(raw);
  if (!parsed.success) throw new TaskFileError(`${source} is invalid (${firstIssue(parsed.error)})`);
  return parsed.data;
}

export function readPacket(cwd: string, taskId: string): TaskPacket | null {
  const rel = packetRelPath(taskId);
  const raw = readJson(cwd, rel);
  return raw === null ? null : parsePacket(raw, rel);
}

export function writePacket(cwd: string, packet: TaskPacket): string {
  return writeJson(cwd, packetRelPath(packet.task_id), TaskPacketSchema.parse(packet));
}

export function listPacketIds(cwd: string): string[] {
  const dir = resolve(cwd, TASKS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter((id) => TaskIdSchema.safeParse(id).success)
    .sort();
}

export function readHandoff(cwd: string, taskId: string): HandoffArtifact | null {
  const rel = handoffRelPath(taskId);
  const raw = readJson(cwd, rel);
  if (raw === null) return null;
  const parsed = HandoffArtifactSchema.safeParse(raw);
  if (!parsed.success) throw new TaskFileError(`${rel} is invalid (${firstIssue(parsed.error)})`);
  return parsed.data;
}

export const writeHandoff = (cwd: string, handoff: HandoffArtifact): string =>
  writeJson(cwd, handoffRelPath(handoff.task_id), HandoffArtifactSchema.parse(handoff));

export function readVerdict(cwd: string, taskId: string): ReviewVerdict | null {
  const rel = verdictRelPath(taskId);
  const raw = readJson(cwd, rel);
  if (raw === null) return null;
  const parsed = ReviewVerdictSchema.safeParse(raw);
  if (!parsed.success) throw new TaskFileError(`${rel} is invalid (${firstIssue(parsed.error)})`);
  return parsed.data;
}

export const writeVerdict = (cwd: string, verdict: ReviewVerdict): string =>
  writeJson(cwd, verdictRelPath(verdict.task_id), ReviewVerdictSchema.parse(verdict));

// --- waivers -----------------------------------------------------------------------------------

export interface WaiverLoad {
  readonly valid: WaiverRecord[];
  /** Lines that did not parse or did not satisfy the schema, such as an agent-approved waiver. */
  readonly invalid: { readonly line: number; readonly problem: string }[];
}

export function readWaivers(cwd: string): WaiverLoad {
  const path = resolve(cwd, WAIVERS_FILE);
  const result: WaiverLoad = { valid: [], invalid: [] };
  if (!existsSync(path)) return result;
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .forEach((text, index) => {
      if (text.trim() === "") return;
      try {
        const parsed = WaiverRecordSchema.safeParse(JSON.parse(text));
        if (parsed.success) result.valid.push(parsed.data);
        else result.invalid.push({ line: index + 1, problem: firstIssue(parsed.error) });
      } catch (error) {
        result.invalid.push({ line: index + 1, problem: `not valid JSON (${(error as Error).message})` });
      }
    });
  return result;
}

export function appendWaiver(cwd: string, waiver: WaiverRecord): void {
  const record = WaiverRecordSchema.parse(waiver);
  const path = resolve(cwd, WAIVERS_FILE);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
}

/** A waiver applies to a gate when it names that gate, has not expired, and matches the task or epic. */
export function waiverCovers(waiver: WaiverRecord, gate: string, packet: Pick<TaskPacket, "task_id" | "epic_id">, now: Date): boolean {
  if (waiver.gate_name !== gate) return false;
  if (new Date(waiver.expires_at).getTime() <= now.getTime()) return false;
  if (waiver.task_id !== undefined) return waiver.task_id === packet.task_id;
  return waiver.epic_id === packet.epic_id;
}

// --- git anchors for packet immutability -------------------------------------------------------

/** True when the packet file is tracked at HEAD (the orchestrator, or a quick claim, has committed it). */
export const isPacketCommitted = (cwd: string, taskId: string): boolean =>
  gitOrNull(cwd, ["cat-file", "-e", `HEAD:${packetRelPath(taskId)}`]) !== null;

export interface PacketOrigin {
  /** The commit that first added the packet after `baseSha`, or `baseSha` itself if it already existed there. */
  readonly sha: string;
  readonly text: string;
}

/**
 * The trust anchor for a packet: the earliest commit in `base..HEAD` that added it (or `base` if it
 * pre-dated the branch). `base_sha` can never be the commit that introduces the packet, because a
 * packet cannot contain the hash of its own commit.
 */
export function findPacketOrigin(cwd: string, baseSha: string, taskId: string): PacketOrigin | null {
  const rel = packetRelPath(taskId);
  const atBase = gitOrNull(cwd, ["show", `${baseSha}:${rel}`]);
  if (atBase !== null) return { sha: baseSha, text: atBase };
  const added = gitOrNull(cwd, ["log", "--diff-filter=A", "--format=%H", "--reverse", `${baseSha}..HEAD`, "--", rel]);
  const first = added?.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
  if (!first) return null;
  const text = gitOrNull(cwd, ["show", `${first}:${rel}`]);
  return text === null ? null : { sha: first, text };
}

export const joinRepo = (cwd: string, rel: string): string => join(cwd, rel);
