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
  const block = [beginTag, ...bodyLines, endTag].join("\n");

  const pattern = new RegExp(
    `${escapeRegExp(beginPrefix)}[^\\n]*-->[\\s\\S]*?${escapeRegExp(endTag)}`,
    "m"
  );

  if (pattern.test(existingContent)) {
    return existingContent.replace(pattern, block);
  }

  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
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
