import { DocsConfigError } from "./errors.js";
import { stableStringify } from "./fingerprint.js";
import {
  detectEol,
  isPlainObject,
  planChanges,
  withEol,
  type ApplyOptions,
  type ApplyResult,
  type ServerEntry,
} from "./merge.js";

/** Writer for JSON harness files that keep servers under a top-level `mcpServers` object. */
export function applyJsonServers(
  existingText: string | null,
  entries: Readonly<Record<string, ServerEntry>>,
  options: ApplyOptions
): ApplyResult {
  const { file, previous = {}, force = false } = options;
  const SERVERS_KEY = "mcpServers";

  const source = existingText?.replace(/^\uFEFF/, "") ?? "";
  let root: Record<string, unknown> = {};
  if (source.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new DocsConfigError(file, `is not valid JSON, refusing to modify it (${(error as Error).message})`);
    }
    if (!isPlainObject(parsed)) throw new DocsConfigError(file, "must contain a JSON object at the top level");
    root = parsed;
  }

  const serversValue = root[SERVERS_KEY];
  if (serversValue !== undefined && !isPlainObject(serversValue)) {
    throw new DocsConfigError(file, `"${SERVERS_KEY}" must be an object`);
  }
  const servers: Record<string, unknown> = serversValue ?? {};

  const desired = Object.fromEntries(Object.entries(entries).map(([n, e]) => [n, stableStringify(e)]));
  const plan = planChanges({
    desired,
    previous,
    force,
    current: (name) => (name in servers ? stableStringify(servers[name]) : undefined),
  });

  if (plan.set.length === 0 && plan.remove.length === 0) {
    return { text: existingText ?? "", changed: false, owned: plan.owned, conflicts: plan.conflicts, updated: plan.set, removed: plan.remove };
  }

  for (const name of plan.remove) delete servers[name];
  for (const name of plan.set) servers[name] = { ...entries[name] };
  root[SERVERS_KEY] = servers;

  const eol = detectEol(source);
  const text = withEol(`${JSON.stringify(root, null, 2)}\n`, eol);
  return { text, changed: true, owned: plan.owned, conflicts: plan.conflicts, updated: plan.set, removed: plan.remove };
}
