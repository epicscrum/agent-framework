import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  exports: Record<string, { types: string; import: string; require: string }>;
};

describe("package.json exports", () => {
  it.each(["./tasks", "./claims", "./validate"])("declares %s with types/import/require pointing at a real source module", (subpath) => {
    const entry = pkg.exports[subpath];
    expect(entry).toBeDefined();
    expect(entry.types).toMatch(/^\.\/dist\/types\/.+\.d\.ts$/);
    expect(entry.import).toMatch(/^\.\/dist\/esm\/.+\.js$/);
    expect(entry.require).toMatch(/^\.\/dist\/cjs\/.+\.js$/);

    const moduleName = subpath.slice(2);
    expect(existsSync(join(root, "src", `${moduleName}.ts`))).toBe(true);
  });
});
