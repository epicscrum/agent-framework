import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as childProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  DispatchSchema,
  TOPOLOGY_IDS,
  TOPOLOGY_PRESETS,
  checkAllowedFiles,
  upsertManagedBlock,
  validateBinaryLoop,
} from "../src/index";

// Pass-through wrapper: real behaviour everywhere except the test that records the gate commands.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

describe("@epicscrum/agent-framework", () => {
  it("provides presets for all 7 topologies", () => {
    expect(TOPOLOGY_IDS).toHaveLength(7);
    for (const id of TOPOLOGY_IDS) {
      expect(TOPOLOGY_PRESETS[id].topology).toBe(id);
    }
  });

  it("enforces allowed_files and forbidden_touches blast radius", () => {
    const pass = checkAllowedFiles(
      ["src/lib/address/index.ts", "src/tests/unit/address.test.ts"],
      ["src/lib/address/**", "src/tests/**"],
      ["firestore.rules"]
    );
    expect(pass.ok).toBe(true);

    const fail = checkAllowedFiles(
      ["firestore.rules", "src/app/page.tsx"],
      ["src/lib/address/**"],
      ["firestore.rules"]
    );
    expect(fail.ok).toBe(false);
    expect(fail.details).toContain("forbidden");
    expect(fail.details).toContain("outside allowed_files");
  });

  it("validates DISPATCH.json and changedFiles via validateBinaryLoop", () => {
    const dir = mkdtempSync(join(tmpdir(), "af-test-"));
    try {
      const dispatch = DispatchSchema.parse({
        epic_id: "EPIC-AF-001",
        status: "READY_FOR_AUDIT",
        allowed_files: ["src/**"],
        forbidden_touches: [".env*"],
      });
      writeFileSync(join(dir, "DISPATCH.json"), JSON.stringify(dispatch), "utf8");

      const report = validateBinaryLoop({
        cwd: dir,
        dispatchPath: "DISPATCH.json",
        changedFiles: ["src/index.ts"],
        skipCommands: true,
      });
      expect(report.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coexists cleanly with @epicscrum/codesentry Managed Blocks", () => {
    const doc = [
      "# App AGENTS.md",
      "<!-- BEGIN @epicscrum/codesentry v3.0.0 (managed — do not edit) -->",
      "- codesentry",
      "<!-- END @epicscrum/codesentry -->",
    ].join("\n");
    const next = upsertManagedBlock(doc, "@epicscrum/agent-framework", "1.0.0", [
      "- topology: dual-agent-loop",
    ]);
    expect(next).toContain("BEGIN @epicscrum/codesentry");
    expect(next).toContain("BEGIN @epicscrum/agent-framework v1.0.0");
  });

  it("runs the scoped @epicscrum/codesentry package for the codesentry gate, never bare codesentry", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const spawn = vi.mocked(childProcess.spawnSync);
    const commands: string[] = [];
    spawn.mockImplementation(((command: string) => {
      commands.push(String(command));
      return { status: 0, stdout: "", stderr: "" };
    }) as unknown as typeof childProcess.spawnSync);
    const dir = mkdtempSync(join(tmpdir(), "af-gate-"));
    try {
      validateBinaryLoop({ cwd: dir });
    } finally {
      spawn.mockImplementation(actual.spawnSync);
      rmSync(dir, { recursive: true, force: true });
    }
    expect(commands).toContain("npx @epicscrum/codesentry scan");
    expect(commands.filter((c) => /^npx\s+codesentry\b/.test(c))).toEqual([]);
  });
});
