import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const cliPath = path.resolve("src/cli/migrate.ts");

async function runCli(command: "preview" | "apply" | "validate", vault: string): Promise<string> {
  const result = await execFileAsync(process.execPath, ["--import", "tsx", cliPath, command, "--vault", vault], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true
  });
  return result.stdout;
}

test("CLI preview, apply, and validate complete a real isolated vault migration", async () => {
  const vault = await fs.mkdtemp(path.join(tmpdir(), "content-index-sync-cli-"));
  try {
    const plugin = path.join(vault, ".obsidian", "plugins", "content-index-sync");
    await fs.mkdir(plugin, { recursive: true });
    await fs.mkdir(path.join(vault, "A"), { recursive: true });
    await fs.writeFile(path.join(plugin, "data.json"), `${JSON.stringify({ schemaVersion: 2, migrationCompleted: false }, null, 2)}\n`, "utf8");
    await fs.writeFile(path.join(vault, "A", "note.md"), "---\nimportance: A｜High\n---\n# 用户笔记\n正文\n", "utf8");

    const preview = JSON.parse(await runCli("preview", vault)) as { summary: { source_notes: number; writes: number; validation_failures: number } };
    assert.equal(preview.summary.source_notes, 1);
    assert.equal(preview.summary.writes, 2);
    assert.equal(preview.summary.validation_failures, 0);
    await assert.rejects(fs.access(path.join(vault, "内容索引.md")));

    await runCli("apply", vault);
    await fs.access(path.join(vault, "内容索引.md"));
    await fs.access(path.join(vault, "A", "内容索引.md"));
    await fs.access(path.join(plugin, "runtime", "state-v2.json"));

    const validation = JSON.parse(await runCli("validate", vault)) as {
      validationFailures: number;
      pendingWrites: number;
      pendingDeletions: number;
    };
    assert.equal(validation.validationFailures, 0);
    assert.equal(validation.pendingWrites, 0);
    assert.equal(validation.pendingDeletions, 0);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});
