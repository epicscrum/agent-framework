import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocsConfig } from "../schemas.js";
import {
  DOCS_PROVIDER_IDS,
  DOCS_PROVIDERS,
  type DocsProviderId,
} from "./providers.js";

export interface ProjectDependencies {
  /** npm package names from every dependency block of `package.json`. */
  readonly npm: ReadonlySet<string>;
  /** Python requirement names from `requirements*.txt` and `pyproject.toml`, normalised, one per line. */
  readonly pythonText: string;
}

const NPM_DEPENDENCY_BLOCKS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function readNpmDependencies(cwd: string): Set<string> {
  const names = new Set<string>();
  const manifestPath = join(cwd, "package.json");
  if (!existsSync(manifestPath)) return names;

  let manifest: unknown;
  try {
    manifest = JSON.parse(readText(manifestPath));
  } catch {
    return names; // A malformed package.json must not break provisioning.
  }
  if (typeof manifest !== "object" || manifest === null) return names;

  for (const block of NPM_DEPENDENCY_BLOCKS) {
    const entries = (manifest as Record<string, unknown>)[block];
    if (typeof entries === "object" && entries !== null) {
      for (const name of Object.keys(entries)) names.add(name);
    }
  }
  return names;
}

/** Drops a trailing `# comment`, leaving any `#` inside quotes alone. */
function stripComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

const normaliseName = (name: string): string => name.toLowerCase().replace(/_/g, "-");

/**
 * Name of a PEP 508 requirement such as `anthropic[bedrock]>=0.40; python_version>'3.9'`.
 * Returns `undefined` for prose (`Replaces anthropic`) and for text that is not a requirement.
 * Extras are dropped, so `mypkg[anthropic]` is `mypkg`, not `anthropic`.
 */
function requirementName(candidate: string): string | undefined {
  const match = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(candidate);
  if (!match) return undefined;
  const rest = match[2];
  if (rest !== "" && !/^[<>=!~;@(,]/.test(rest)) return undefined;
  return normaliseName(match[1]);
}

function namesFromRequirementsTxt(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trim();
    if (line === "" || line.startsWith("-")) continue; // blank, or an option such as -r other.txt
    const name = requirementName(line);
    if (name) names.push(name);
  }
  return names;
}

/** pyproject keys whose values are prose or metadata, never dependency lists. */
const PYPROJECT_METADATA_KEY =
  /^\s*(name|description|summary|readme|license|keywords|authors|maintainers|classifiers|requires-python|python|version|homepage|repository|documentation)\s*=/i;

function namesFromPyproject(text: string): string[] {
  const names: string[] = [];
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw);
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    if (PYPROJECT_METADATA_KEY.test(line)) continue;
    for (const match of line.matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)) {
      const name = requirementName(match[1] ?? match[2] ?? "");
      if (name) names.push(name);
    }
    if (/dependencies/i.test(section)) {
      // Poetry style: `anthropic = "^0.40"` under a dependencies table.
      const key = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/.exec(line);
      if (key) names.push(normaliseName(key[1]));
    }
  }
  return names;
}

function readPythonText(cwd: string): string {
  const names: string[] = [];
  if (existsSync(cwd)) {
    for (const entry of readdirSync(cwd)) {
      if (/^requirements.*\.txt$/i.test(entry)) names.push(...namesFromRequirementsTxt(readText(join(cwd, entry))));
    }
  }
  names.push(...namesFromPyproject(readText(join(cwd, "pyproject.toml"))));
  return names.join("\n");
}

export function readProjectDependencies(cwd: string): ProjectDependencies {
  return { npm: readNpmDependencies(cwd), pythonText: readPythonText(cwd) };
}

/**
 * Whole-name match: `anthropic` matches `anthropic>=0.40` but not `anthropic-extras`
 * or `my-anthropic`. Python names are compared case-insensitively.
 */
function pythonMentions(text: string, name: string): boolean {
  if (!text) return false;
  const boundary = "A-Za-z0-9_.-";
  const pattern = new RegExp(
    `(^|[^${boundary}])${escapeRegExp(name)}($|[^${boundary}])`,
    "im"
  );
  return pattern.test(text);
}

/** Providers whose dependency markers appear in the project, in registry order. */
export function detectDocsProviders(deps: ProjectDependencies): DocsProviderId[] {
  return DOCS_PROVIDER_IDS.filter((id) => {
    const { npm, python } = DOCS_PROVIDERS[id].detect;
    return (
      npm.some((name) => deps.npm.has(name)) ||
      python.some((name) => pythonMentions(deps.pythonText, name))
    );
  });
}

/**
 * Final provider set for a repo: explicit `providers`, plus auto-detected ones when
 * `autoDetect` is on, plus providers tied to an enabled harness. Registry order, no duplicates.
 * Returns an empty list when the config has no `docs` section, so existing repos are unchanged.
 */
export function resolveDocsProviders(
  docs: DocsConfig | undefined,
  deps: ProjectDependencies
): DocsProviderId[] {
  if (!docs) return [];

  const enabled = new Set<DocsProviderId>(docs.providers);
  if (docs.autoDetect) {
    for (const id of detectDocsProviders(deps)) enabled.add(id);
  }
  for (const id of DOCS_PROVIDER_IDS) {
    const tiedTo = DOCS_PROVIDERS[id].enabledByHarness;
    if (tiedTo && docs.harnesses.includes(tiedTo)) enabled.add(id);
  }
  return DOCS_PROVIDER_IDS.filter((id) => enabled.has(id));
}
