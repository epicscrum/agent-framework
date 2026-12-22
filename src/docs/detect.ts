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
  /** Raw text of `requirements*.txt` and `pyproject.toml`, scanned for whole-name matches. */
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

function readPythonText(cwd: string): string {
  const parts: string[] = [];
  if (existsSync(cwd)) {
    for (const entry of readdirSync(cwd)) {
      if (/^requirements.*\.txt$/i.test(entry)) parts.push(readText(join(cwd, entry)));
    }
  }
  parts.push(readText(join(cwd, "pyproject.toml")));
  return parts.join("\n");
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
