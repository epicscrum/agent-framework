import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A throwaway real git repository for gate tests. Nothing here mocks git. */
export interface GitFixture {
  readonly dir: string;
  /** The initial commit, usable as a packet `base_sha`. */
  readonly baseSha: string;
  git(...args: string[]): string;
  write(path: string, content?: string): void;
  commit(message: string): string;
  head(): string;
  cleanup(): void;
}

const ISOLATED_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function createGitFixture(
  files: Record<string, string> = { "README.md": "# fixture\n", "src/index.ts": "export {};\n" }
): GitFixture {
  const dir = mkdtempSync(join(tmpdir(), "af-fixture-"));

  const run = (args: string[]): string => {
    const result = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...ISOLATED_ENV },
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  };

  const write = (path: string, content = `// ${path}\n`): void => {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };

  run(["init", "-q", "-b", "main"]);
  run(["config", "core.autocrlf", "false"]);
  run(["config", "commit.gpgsign", "false"]);
  run(["config", "user.name", "Fixture"]);
  run(["config", "user.email", "fixture@example.invalid"]);
  for (const [path, content] of Object.entries(files)) write(path, content);
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "base"]);
  const baseSha = run(["rev-parse", "HEAD"]).trim();

  return {
    dir,
    baseSha,
    git: (...args) => run(args),
    write,
    commit: (message) => {
      run(["add", "-A"]);
      run(["commit", "-q", "-m", message]);
      return run(["rev-parse", "HEAD"]).trim();
    },
    head: () => run(["rev-parse", "HEAD"]).trim(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
