import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DocsConfigError } from "./errors.js";

/**
 * Ownership ledger for docs MCP entries (EPIC-AF-005 Subtask 5), kept in the shared
 * `.epicscrum/sync-manifest.json` from agent-framework-spec §4.4:
 *
 *   {
 *     "version": 1,
 *     "agent-framework": { "mcp": { ".mcp.json": { "geminiDocs": "<sha256 hex>" } } }
 *   }
 *
 * Only the `agent-framework.mcp` section is read or written. Every other key, including sections
 * owned by other `@epicscrum/*` packages, is preserved.
 */

export const SYNC_MANIFEST_PATH = ".epicscrum/sync-manifest.json";
const SECTION = "agent-framework";
const MCP_KEY = "mcp";

/** Project-relative file → server name → sha256 of the entry we last wrote. */
export type McpOwnership = Readonly<Record<string, Readonly<Record<string, string>>>>;

export type SyncManifest = Readonly<Record<string, unknown>> & { readonly version: number };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseSyncManifest(text: string | null): SyncManifest {
  if (text === null || text.trim() === "") return { version: 1 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new DocsConfigError(SYNC_MANIFEST_PATH, `is not valid JSON (${(error as Error).message})`);
  }
  if (!isPlainObject(parsed)) throw new DocsConfigError(SYNC_MANIFEST_PATH, "must contain a JSON object");
  return { ...parsed, version: typeof parsed.version === "number" ? parsed.version : 1 };
}

export function getMcpOwnership(manifest: SyncManifest): McpOwnership {
  const section = manifest[SECTION];
  if (section === undefined) return {};
  if (!isPlainObject(section)) throw new DocsConfigError(SYNC_MANIFEST_PATH, `"${SECTION}" must be an object`);

  const mcp = section[MCP_KEY];
  if (mcp === undefined) return {};
  if (!isPlainObject(mcp)) throw new DocsConfigError(SYNC_MANIFEST_PATH, `"${SECTION}.${MCP_KEY}" must be an object`);

  const result: Record<string, Record<string, string>> = {};
  for (const [file, entries] of Object.entries(mcp)) {
    if (!isPlainObject(entries)) {
      throw new DocsConfigError(SYNC_MANIFEST_PATH, `"${SECTION}.${MCP_KEY}.${file}" must be an object`);
    }
    const names: Record<string, string> = {};
    for (const [name, hash] of Object.entries(entries)) {
      if (typeof hash !== "string") {
        throw new DocsConfigError(SYNC_MANIFEST_PATH, `hash for "${file}" / "${name}" must be a string`);
      }
      names[name] = hash;
    }
    result[file] = names;
  }
  return result;
}

/** Replaces the MCP ownership section, dropping empty files and leaving all other manifest keys alone. */
export function setMcpOwnership(manifest: SyncManifest, ownership: McpOwnership): SyncManifest {
  const sorted: Record<string, Record<string, string>> = {};
  for (const file of Object.keys(ownership).sort()) {
    const names = Object.keys(ownership[file]).sort();
    if (names.length === 0) continue;
    sorted[file] = Object.fromEntries(names.map((name) => [name, ownership[file][name]]));
  }

  const { [SECTION]: existingSection, ...rest } = manifest;
  const section: Record<string, unknown> = isPlainObject(existingSection) ? { ...existingSection } : {};
  if (Object.keys(sorted).length > 0) section[MCP_KEY] = sorted;
  else delete section[MCP_KEY];

  const next: Record<string, unknown> = { ...rest };
  if (Object.keys(section).length > 0) next[SECTION] = section;
  return next as SyncManifest;
}

const FILES_KEY = "files";

/** Project-relative path (or `path#part` for a merged JSON entry) to the sha256 of what we last wrote. */
export type FileOwnership = Readonly<Record<string, string>>;

export function getFileOwnership(manifest: SyncManifest): FileOwnership {
  const section = manifest[SECTION];
  if (section === undefined) return {};
  if (!isPlainObject(section)) throw new DocsConfigError(SYNC_MANIFEST_PATH, `"${SECTION}" must be an object`);
  const files = section[FILES_KEY];
  if (files === undefined) return {};
  if (!isPlainObject(files)) throw new DocsConfigError(SYNC_MANIFEST_PATH, `"${SECTION}.${FILES_KEY}" must be an object`);
  const result: Record<string, string> = {};
  for (const [path, hash] of Object.entries(files)) {
    if (typeof hash !== "string") throw new DocsConfigError(SYNC_MANIFEST_PATH, `hash for "${path}" must be a string`);
    result[path] = hash;
  }
  return result;
}

/** Replaces the file ownership section, leaving the MCP section and every other manifest key alone. */
export function setFileOwnership(manifest: SyncManifest, ownership: FileOwnership): SyncManifest {
  const { [SECTION]: existingSection, ...rest } = manifest;
  const section: Record<string, unknown> = isPlainObject(existingSection) ? { ...existingSection } : {};
  const keys = Object.keys(ownership).sort();
  if (keys.length > 0) section[FILES_KEY] = Object.fromEntries(keys.map((key) => [key, ownership[key]]));
  else delete section[FILES_KEY];

  const next: Record<string, unknown> = { ...rest };
  if (Object.keys(section).length > 0) next[SECTION] = section;
  return next as SyncManifest;
}

export function serializeSyncManifest(manifest: SyncManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function readSyncManifest(cwd: string): SyncManifest {
  const path = resolve(cwd, SYNC_MANIFEST_PATH);
  return parseSyncManifest(existsSync(path) ? readFileSync(path, "utf8") : null);
}

/**
 * Writes the manifest only when its content changes. A manifest that does not exist yet and
 * would hold nothing but `version` is not created. Returns whether the file was written.
 */
export function writeSyncManifest(cwd: string, manifest: SyncManifest): boolean {
  const path = resolve(cwd, SYNC_MANIFEST_PATH);
  const exists = existsSync(path);
  if (!exists && Object.keys(manifest).every((key) => key === "version")) return false;

  const next = serializeSyncManifest(manifest);
  if (exists && readFileSync(path, "utf8") === next) return false;

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next, "utf8");
  return true;
}
