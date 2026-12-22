import { sha256Hex } from "./fingerprint.js";

/** Shared merge rules for the harness writers: ownership planning and small text helpers. */

export type ServerEntry = Readonly<Record<string, unknown>>;

export type ConflictReason = "unowned-entry-exists" | "owned-entry-modified";

export interface DocsConflict {
  readonly name: string;
  readonly reason: ConflictReason;
}

export interface ApplyOptions {
  /** Project-relative file path, used in error messages. */
  readonly file: string;
  /** Server name → sha256 of the fingerprint we last wrote, from the sync manifest. */
  readonly previous?: Readonly<Record<string, string>>;
  /** Overwrite or remove entries even when they were modified or are not ours. */
  readonly force?: boolean;
}

export interface ApplyResult {
  readonly text: string;
  readonly changed: boolean;
  /** Ownership to record after this write: server name → sha256 of its fingerprint. */
  readonly owned: Readonly<Record<string, string>>;
  readonly conflicts: readonly DocsConflict[];
  /** Entry names that were (or, for a dry run, would be) added or rewritten. */
  readonly updated: readonly string[];
  /** Entry names that were (or would be) removed. */
  readonly removed: readonly string[];
}

export interface Plan {
  readonly set: string[];
  readonly remove: string[];
  readonly owned: Record<string, string>;
  readonly conflicts: DocsConflict[];
}

export function planChanges(input: {
  readonly desired: Readonly<Record<string, string>>;
  readonly previous: Readonly<Record<string, string>>;
  readonly current: (name: string) => string | undefined;
  readonly force: boolean;
  /** Names that exist outside anything we can safely replace (for example foreign TOML tables). */
  readonly locked?: (name: string) => boolean;
}): Plan {
  const { desired, previous, current, force, locked } = input;
  const plan: Plan = { set: [], remove: [], owned: {}, conflicts: [] };

  for (const [name, want] of Object.entries(desired)) {
    if (locked?.(name)) {
      plan.conflicts.push({ name, reason: "unowned-entry-exists" });
      continue;
    }
    const wantHash = sha256Hex(want);
    const cur = current(name);
    if (cur === undefined) {
      plan.set.push(name);
      plan.owned[name] = wantHash;
    } else if (cur === want) {
      // Already correct. Only keep owning it if we wrote it before. An identical entry the user already
      // had stays theirs, so disabling docs later can never delete it.
      if (previous[name] !== undefined) plan.owned[name] = wantHash;
    } else {
      const prev = previous[name];
      if (force || (prev !== undefined && prev === sha256Hex(cur))) {
        plan.set.push(name);
        plan.owned[name] = wantHash;
      } else {
        plan.conflicts.push({
          name,
          reason: prev !== undefined ? "owned-entry-modified" : "unowned-entry-exists",
        });
        if (prev !== undefined) plan.owned[name] = prev;
      }
    }
  }

  for (const [name, prev] of Object.entries(previous)) {
    if (name in desired) continue;
    const cur = current(name);
    if (cur === undefined) continue; // Already gone.
    if (force || sha256Hex(cur) === prev) plan.remove.push(name);
    else {
      plan.conflicts.push({ name, reason: "owned-entry-modified" });
      plan.owned[name] = prev;
    }
  }
  return plan;
}

export const detectEol = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");
export const withEol = (text: string, eol: string): string => (eol === "\n" ? text : text.replace(/\n/g, eol));

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
