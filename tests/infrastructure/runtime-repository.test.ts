import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeRepository } from "../../src/infrastructure/runtime-repository";
import type { TransactionRecord } from "../../src/domain/model";
import { noteRecord, runtimeState, syncPlan } from "../helpers/fixtures";

async function withRepository(run: (repository: RuntimeRepository, root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "content-index-runtime-"));
  try {
    const app = { vault: { adapter: { getBasePath: () => root }, configDir: ".obsidian" } };
    const repository = new RuntimeRepository(app as never, { id: "content-index-sync" } as never);
    await run(repository, root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("runtime repository rejects adapters without a desktop base path", () => {
  assert.throws(
    () => new RuntimeRepository({ vault: { adapter: {}, configDir: ".obsidian" } } as never, { id: "content-index-sync" } as never),
    /desktop file-system adapter/u
  );
});

test("state, tasks, TODO, and logs are written atomically and can be read back", async () => {
  await withRepository(async (repository) => {
    assert.equal(await repository.loadState(), null);
    const state = runtimeState([noteRecord("A/note.md")]);
    await repository.saveState(state);
    assert.deepEqual(await repository.loadState(), state);

    const plan = syncPlan({
      generatedAt: "2026-08-14T00:00:00.000Z",
      tasks: [{
        key: "todo\u001fA/内容索引.md\u001fA/note.md",
        status: "todo",
        title: "note",
        sourceNote: "A/note.md",
        ownerIndex: "A/内容索引.md",
        reason: "new_or_unindexed_note",
        actionHint: "补摘要",
        changedAt: "2026-08-14T00:00:00.000Z"
      }]
    });
    await repository.saveTasks(plan);
    const taskPayload = JSON.parse((await repository.readRuntimeText("tasks.json"))!) as { task_count: number };
    assert.equal(taskPayload.task_count, 1);
    assert.match((await repository.readRuntimeText("TODO.md"))!, /A\/note\.md.*补摘要/u);

    await repository.appendLog({ event: "test", value: 1 });
    const log = (await repository.readRuntimeText("content-index-sync.log"))!.trim();
    assert.equal(JSON.parse(log).event, "test");
    const names = await fs.readdir(repository.getRuntimePath());
    assert.equal(names.some((name) => name.endsWith(".tmp")), false);
  });
});

test("invalid or malformed state is never accepted as a runtime baseline", async () => {
  await withRepository(async (repository) => {
    await repository.ensureDirectories();
    await fs.writeFile(path.join(repository.getRuntimePath(), "state-v2.json"), '{"schemaVersion":1}\n', "utf8");
    assert.equal(await repository.loadState(), null);
    await fs.writeFile(path.join(repository.getRuntimePath(), "state-v2.json"), "not-json", "utf8");
    await assert.rejects(repository.loadState(), SyntaxError);
  });
});

test("incomplete transactions load in creation order and failed transactions can be superseded", async () => {
  await withRepository(async (repository) => {
    const transaction = (id: string, status: TransactionRecord["status"], createdAt: string): TransactionRecord => ({
      id,
      status,
      createdAt,
      operations: []
    });
    await repository.saveTransaction(transaction("later", "writing", "2026-08-02T00:00:00Z"));
    await repository.saveTransaction(transaction("done", "committed", "2026-08-03T00:00:00Z"));
    await repository.saveTransaction(transaction("earlier", "prepared", "2026-08-01T00:00:00Z"));
    await repository.saveTransaction(transaction("conflict", "failed", "2026-08-04T00:00:00Z"));

    assert.deepEqual((await repository.loadIncompleteTransactions()).map((item) => item.id), ["earlier", "later"]);
    assert.equal(await repository.supersedeFailedTransactions("2026-08-14T00:00:00Z"), 1);
    assert.equal(await repository.supersedeFailedTransactions("2026-08-15T00:00:00Z"), 0);
    const archived = JSON.parse((await repository.readRuntimeText("transactions/conflict.json"))!) as TransactionRecord;
    assert.equal(archived.status, "superseded");
    assert.match(archived.resolution ?? "", /2026-08-14/u);
  });
});
