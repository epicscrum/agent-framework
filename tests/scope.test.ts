import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config";
import {
  GitError,
  checkScope,
  collectChangedFiles,
  computeModeSignals,
  git,
  heavierMode,
  parseNameStatusZ,
  parsePathsZ,
  riskOf,
} from "../src/scope";
import { createGitFixture, type GitFixture } from "./helpers/git-fixture";

let fixture: GitFixture | undefined;
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

const repo = (files?: Record<string, string>): GitFixture => (fixture = createGitFixture(files));
const pathsOf = (f: GitFixture): string[] => collectChangedFiles(f.dir, f.baseSha).map((file) => file.path);

describe("parsers", () => {
  it("parses NUL-delimited name-status output", () => {
    expect(parseNameStatusZ("M\0src/a.ts\0D\0src/b c.ts\0")).toEqual([
      { status: "M", path: "src/a.ts" },
      { status: "D", path: "src/b c.ts" },
    ]);
    expect(parseNameStatusZ("")).toEqual([]);
  });

  it("parses NUL-delimited path lists", () => {
    expect(parsePathsZ("a\0b c\0")).toEqual(["a", "b c"]);
    expect(parsePathsZ("")).toEqual([]);
  });
});

describe("collectChangedFiles (the G2 / C2 bugs)", () => {
  it("is empty on a clean tree", () => {
    expect(pathsOf(repo())).toEqual([]);
  });

  it("sees a file committed on the branch, which bare `git diff --name-only` misses", () => {
    const f = repo();
    f.write("src/new.ts");
    f.commit("add");
    expect(f.git("diff", "--name-only").trim()).toBe(""); // the v1 behaviour: nothing
    expect(collectChangedFiles(f.dir, f.baseSha)).toEqual([{ path: "src/new.ts", status: "A", sources: ["committed"] }]);
  });

  it("sees staged, unstaged and untracked changes", () => {
    const f = repo();
    f.write("src/staged.ts");
    f.git("add", "src/staged.ts");
    f.write("src/index.ts", "export const x = 1;\n"); // unstaged edit to a tracked file
    f.write("docs/untracked.md");
    const byPath = Object.fromEntries(collectChangedFiles(f.dir, f.baseSha).map((c) => [c.path, c]));
    expect(byPath["src/staged.ts"].sources).toEqual(["staged"]);
    expect(byPath["src/index.ts"].sources).toEqual(["unstaged"]);
    expect(byPath["docs/untracked.md"]).toMatchObject({ status: "?", sources: ["untracked"] });
  });

  it("merges sources when a path changed in more than one place", () => {
    const f = repo();
    f.write("src/index.ts", "export const a = 1;\n");
    f.commit("edit");
    f.write("src/index.ts", "export const a = 2;\n");
    const [only] = collectChangedFiles(f.dir, f.baseSha);
    expect(only.path).toBe("src/index.ts");
    expect(only.sources).toEqual(["committed", "unstaged"]);
  });

  it("reports a committed deletion and a staged deletion", () => {
    const f = repo({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    f.git("rm", "-q", "a.txt");
    f.commit("delete a");
    f.git("rm", "-q", "--cached", "b.txt");
    const changes = Object.fromEntries(collectChangedFiles(f.dir, f.baseSha).map((c) => [c.path, c.status]));
    expect(changes["a.txt"]).toBe("D");
    expect(changes["b.txt"]).toBe("D");
  });

  it("reports a rename as delete + add so the OLD path is checked too", () => {
    const f = repo({ "secret/old.ts": "export {};\n", "src/index.ts": "x\n" });
    f.git("mv", "secret/old.ts", "src/moved.ts");
    f.commit("move into scope");
    const changes = Object.fromEntries(collectChangedFiles(f.dir, f.baseSha).map((c) => [c.path, c.status]));
    expect(changes).toEqual({ "secret/old.ts": "D", "src/moved.ts": "A" });
    const scope = checkScope(Object.keys(changes), ["src/**"]);
    expect(scope.ok).toBe(false);
    expect(scope.violations).toEqual([{ path: "secret/old.ts", reason: "outside_allowed_files" }]);
  });

  it("keeps spaces, quotes and non-ASCII names intact", () => {
    const f = repo();
    f.write("src/naïve file.ts");
    f.write("src/日本語.ts");
    f.commit("odd names");
    expect(pathsOf(f)).toEqual(["src/naïve file.ts", "src/日本語.ts"].sort());
  });

  it("honours .gitignore for untracked files", () => {
    const f = repo({ ".gitignore": "dist/\n", "a.txt": "a" });
    f.write("dist/out.js");
    f.write("src/real.ts");
    expect(pathsOf(f)).toEqual(["src/real.ts"]);
  });

  it("works from a branch that has diverged from base", () => {
    const f = repo();
    f.git("switch", "-q", "-c", "feature");
    f.write("src/feature.ts");
    f.commit("feature");
    expect(pathsOf(f)).toEqual(["src/feature.ts"]);
  });

  it("throws GitError for an unknown base", () => {
    const f = repo();
    expect(() => collectChangedFiles(f.dir, "f".repeat(40))).toThrow(GitError);
  });
});

describe("git helper", () => {
  it("throws GitError with the command on failure", () => {
    const f = repo();
    expect(() => git(f.dir, ["rev-parse", "--verify", "no-such-ref"])).toThrow(/rev-parse/);
  });
});

describe("checkScope", () => {
  it("passes in-scope paths", () => {
    expect(checkScope(["src/a.ts", "tests/a.test.ts"], ["src/**", "tests/**"]).ok).toBe(true);
  });

  it("flags out-of-scope paths and reports each one", () => {
    const result = checkScope(["src/a.ts", "package.json", "docs/x.md"], ["src/**"]);
    expect(result.violations).toEqual([
      { path: "package.json", reason: "outside_allowed_files" },
      { path: "docs/x.md", reason: "outside_allowed_files" },
    ]);
  });

  it("lets forbidden_touches win over allowed_files", () => {
    const result = checkScope(["src/auth/keys.ts"], ["src/**"], ["src/auth/**"]);
    expect(result.violations).toEqual([{ path: "src/auth/keys.ts", reason: "forbidden" }]);
  });

  it("forbids case-variants and dotfiles even though allowed_files is strict", () => {
    expect(checkScope(["Secrets/.Key"], ["**"], ["secrets/**"]).violations[0].reason).toBe("forbidden");
    expect(checkScope(["src/.hidden.ts"], ["src/**"]).ok).toBe(false); // strict allow: wildcard does not cover dotfiles
    expect(checkScope(["SRC/a.ts"], ["src/**"]).ok).toBe(false); // strict allow: case matters
  });

  it("skips exempt paths without counting them", () => {
    const result = checkScope([".agents/a2a/tasks/T1.json", "src/a.ts"], ["src/**"], [], [".agents/a2a/tasks/T1.json"]);
    expect(result).toEqual({ ok: true, checked: 1, violations: [] });
  });

  it("rejects path traversal and absolute paths", () => {
    expect(checkScope(["../outside.ts"], ["**"]).ok).toBe(false);
    expect(checkScope(["/etc/passwd"], ["**"]).ok).toBe(false);
  });
});

describe("risk and mode signals", () => {
  const config = defaultConfig("dual-agent-loop");

  it("classifies risk from the configured floors", () => {
    expect(riskOf(config, ["src/a.ts"])).toBe("low");
    expect(riskOf(config, ["package-lock.json"])).toBe("medium");
    expect(riskOf(config, ["tsconfig.cjs.json"])).toBe("medium");
    expect(riskOf(config, ["package.json"])).toBe("high");
    expect(riskOf(config, [".github/workflows/ci.yml"])).toBe("high");
    expect(riskOf(config, [".claude/settings.json"])).toBe("high");
    expect(riskOf(config, ["agent-framework.config.json"])).toBe("high");
    expect(riskOf(config, ["app/billing/charge.ts"])).toBe("high");
    expect(riskOf(config, ["PACKAGE.JSON"])).toBe("high"); // case-folded
    expect(riskOf(config, ["src/a.ts", "package-lock.json", ".github/x.yml"])).toBe("high");
  });

  it("derives the lightest allowed mode from file count and risk", () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.ts`);
    expect(computeModeSignals(config, files(1)).required_mode).toBe("solo");
    expect(computeModeSignals(config, files(2)).required_mode).toBe("solo");
    expect(computeModeSignals(config, files(3)).required_mode).toBe("dual-simple");
    expect(computeModeSignals(config, files(10)).required_mode).toBe("dual-simple");
    expect(computeModeSignals(config, files(11)).required_mode).toBe("a2a-complex");
    expect(computeModeSignals(config, ["package-lock.json"]).required_mode).toBe("dual-simple");
    expect(computeModeSignals(config, ["package.json"]).required_mode).toBe("a2a-complex");
    expect(computeModeSignals(config, [])).toEqual({ file_count: 0, risk: "low", required_mode: "solo" });
  });

  it("picks the heavier of two modes", () => {
    expect(heavierMode("solo", "dual-simple")).toBe("dual-simple");
    expect(heavierMode("a2a-complex", "solo")).toBe("a2a-complex");
  });
});
