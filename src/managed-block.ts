import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function upsertManagedBlock(
  existingContent: string,
  packageName: string,
  version: string,
  bodyLines: readonly string[]
): string {
  const beginPrefix = `<!-- BEGIN ${packageName}`;
  const beginTag = `<!-- BEGIN ${packageName} v${version} (managed — do not edit) -->`;
  const endTag = `<!-- END ${packageName} -->`;
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const block = [beginTag, ...bodyLines, endTag].join(eol);

  const pattern = new RegExp(
    `${escapeRegExp(beginPrefix)}[^\\n]*-->[\\s\\S]*?${escapeRegExp(endTag)}`,
    "m"
  );

  if (pattern.test(existingContent)) {
    return existingContent.replace(pattern, () => block);
  }

  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${block}${eol}`;
  return `${trimmed}${eol}${eol}${block}${eol}`;
}

/** Removes the package's managed block, leaving all other content and spacing intact. */
export function removeManagedBlock(existingContent: string, packageName: string): string {
  const pattern = new RegExp(
    `(?:\\r?\\n)*${escapeRegExp(`<!-- BEGIN ${packageName}`)}[^\\n]*-->[\\s\\S]*?${escapeRegExp(`<!-- END ${packageName} -->`)}(?:\\r?\\n)*`
  );
  if (!pattern.test(existingContent)) return existingContent;

  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const remaining = existingContent
    .replace(pattern, `${eol}${eol}`)
    .replace(/^(?:\r?\n)+/, "")
    .trimEnd();
  return remaining === "" ? "" : `${remaining}${eol}`;
}

export function syncManagedBlockFile(
  filePath: string,
  packageName: string,
  version: string,
  bodyLines: readonly string[]
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const existing = existsSync(filePath)
    ? readFileSync(filePath, "utf8")
    : "# Agent Instructions\n";
  const updated = upsertManagedBlock(existing, packageName, version, bodyLines);
  writeFileSync(filePath, updated, "utf8");
}
