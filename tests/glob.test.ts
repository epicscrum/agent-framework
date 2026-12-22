import { describe, expect, it } from "vitest";
import { matchesAny, matchesGlob, type GlobOptions } from "../src/glob";

type Row = readonly [path: string, glob: string, expected: boolean, options?: GlobOptions];

const TABLE: readonly Row[] = [
  // Exact paths and single-segment wildcards.
  ["src/index.ts", "src/index.ts", true],
  ["src/index.ts", "src/other.ts", false],
  ["src/index.ts", "src/*.ts", true],
  ["src/a/index.ts", "src/*.ts", false],
  ["src/index.ts", "*", false],
  ["index.ts", "*", true],
  ["index.ts", "*.ts", true],
  ["index.tsx", "*.ts", false],

  // `**` semantics: the C1 bug was `src/**/x.ts` failing to match `src/x.ts`.
  ["src/x.ts", "src/**/x.ts", true],
  ["src/a/x.ts", "src/**/x.ts", true],
  ["src/a/b/c/x.ts", "src/**/x.ts", true],
  ["src/a/y.ts", "src/**/x.ts", false],
  ["x.ts", "**/x.ts", true],
  ["a/b/x.ts", "**/x.ts", true],
  ["src/a", "src/**", true],
  ["src/a/b/c", "src/**", true],
  ["src", "src/**", false],
  ["srcs/a", "src/**", false],
  ["anything/at/all", "**", true],
  ["a.ts", "**", true],
  ["a/b/x.ts", "**/b/**/x.ts", true],
  ["a/c/x.ts", "**/b/**/x.ts", false],
  ["a/b/c/x.ts", "**/b/**/x.ts", true],

  // `?` is one character, not a regex quantifier.
  ["a.ts", "?.ts", true],
  ["ab.ts", "?.ts", false],
  ["a.ts", "a?ts", true],
  ["a/b", "a?b", false],
  ["file?.ts", "file?.ts", true],

  // Character classes and alternatives.
  ["a1.ts", "a[0-9].ts", true],
  ["ab.ts", "a[0-9].ts", false],
  ["ab.ts", "a[!0-9].ts", true],
  ["a1.ts", "a[!0-9].ts", false],
  ["a.ts", "{a,b}.ts", true],
  ["b.ts", "{a,b}.ts", true],
  ["c.ts", "{a,b}.ts", false],
  ["src/a.ts", "{src,lib}/*.ts", true],
  ["lib/a.ts", "{src,lib}/*.ts", true],
  ["test/a.ts", "{src,lib}/*.ts", false],
  ["tsconfig.json", "tsconfig*.json", true],
  ["tsconfig.cjs.json", "tsconfig*.json", true],
  ["tsconfig/x.json", "tsconfig*.json", false],

  // Regex metacharacters in names are literal.
  ["a+b.ts", "a+b.ts", true],
  ["aab.ts", "a+b.ts", false],
  ["a(b).ts", "a(b).ts", true],
  ["a.b", "a.b", true],
  ["axb", "a.b", false],
  ["a$b", "a$b", true],

  // Dotfiles: wildcards skip them unless dot is enabled or the pattern names the dot.
  [".env", "*", false],
  [".env", "*", true, { dot: true }],
  [".env", ".*", true],
  [".env.local", ".env*", true],
  [".github/workflows/ci.yml", "**", false],
  [".github/workflows/ci.yml", "**", true, { dot: true }],
  [".github/workflows/ci.yml", ".github/**", true],
  ["src/.hidden/x.ts", "src/**", false],
  ["src/.hidden/x.ts", "src/**", true, { dot: true }],
  ["src/.hidden/x.ts", "src/**/x.ts", false],
  ["src/.hidden/x.ts", "src/**/x.ts", true, { dot: true }],
  ["secrets/.key", "secrets/**", true, { dot: true }],
  ["secrets/.key", "secrets/**", false],
  ["a/.env", "**/.env*", true],

  // Windows separators, in the path and in the glob.
  ["src\\a\\b.ts", "src/**/*.ts", true],
  ["src/a/b.ts", "src\\**\\*.ts", true],
  ["src\\x.ts", "src/**/x.ts", true],
  ["./src/x.ts", "src/x.ts", true],
  ["src/x.ts", "./src/x.ts", true],

  // Case: exact by default, folded on request.
  ["SRC/x.ts", "src/**", false],
  ["SRC/x.ts", "src/**", true, { ignoreCase: true }],
  ["src/X.TS", "src/x.ts", false],
  ["src/X.TS", "src/x.ts", true, { ignoreCase: true }],
  ["Firestore.Rules", "firestore.rules", true, { ignoreCase: true }],

  // Never match anything that escapes the repo.
  ["../x.ts", "**", false, { dot: true }],
  ["src/../x.ts", "**", false, { dot: true }],
  ["/etc/passwd", "**", false, { dot: true }],
  ["C:/x.ts", "**", false, { dot: true }],
  ["C:\\x.ts", "**", false, { dot: true }],
  ["a//b", "a/**", false, { dot: true }],
  ["", "**", false],
  ["a.ts", "", false],
];

describe("matchesGlob table", () => {
  for (const [path, glob, expected, options] of TABLE) {
    const label = `${JSON.stringify(path)} vs ${JSON.stringify(glob)}${options ? ` ${JSON.stringify(options)}` : ""} => ${expected}`;
    it(label, () => {
      expect(matchesGlob(path, glob, options)).toBe(expected);
    });
  }
});

describe("matchesAny", () => {
  it("is true if any glob matches and false for an empty list", () => {
    expect(matchesAny("src/a.ts", ["lib/**", "src/**"])).toBe(true);
    expect(matchesAny("src/a.ts", ["lib/**"])).toBe(false);
    expect(matchesAny("src/a.ts", [])).toBe(false);
  });
});

describe("matchesGlob source", () => {
  it("is self-contained so hook scripts can embed it verbatim", () => {
    const source = matchesGlob.toString();
    // Rebuild the function from its own source with no access to this module's scope.
    const rebuilt = new Function(`return (${source})`)() as typeof matchesGlob;
    for (const [path, glob, expected, options] of TABLE) {
      expect(rebuilt(path, glob, options), `${path} vs ${glob}`).toBe(expected);
    }
  });
});
