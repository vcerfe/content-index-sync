import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { SyncCoordinator } from "../../src/application/sync-coordinator";
import type { ContentIndexSettings, RuntimeState, SyncPlan } from "../../src/domain/model";
import { scannedNote } from "../helpers/fixtures";

class FakeScanner {
  calls: Array<{ settings: ContentIndexSettings; previous: RuntimeState | null; options: { deep: boolean; forcePaths?: ReadonlySet<string> } }> = [];

  async scan(settings: ContentIndexSettings, previous: RuntimeState | null, options: { deep: boolean; forcePaths?: ReadonlySet<string> }) {
    this.calls.push({ settings, previous, options });
    return {
      notes: [scannedNote("A/note.md")],
      indexes: new Map<string, string>(),
      externalIndexReferences: new Map<string, string[]>()
    };
  }
}

class FakeRuntime {
  state: RuntimeState | null = null;
  legacy: { files?: Record<string, Record<string, unknown>> } | null = null;
  logs: Array<Record<string, unknown>> = [];
  savedState: RuntimeState | null = null;
  savedPlan: SyncPlan | null = null;

  async loadState(): Promise<RuntimeState | null> { return this.state; }
  async loadLegacyState() { return this.legacy; }
  async appendLog(event: Record<string, unknown>): Promise<void> { this.logs.push(event); }
  async saveState(state: RuntimeState): Promise<void> { this.savedState = state; }
  async saveTasks(plan: SyncPlan): Promise<void> { this.savedPlan = plan; }
}

function fixture(execute?: (plan: SyncPlan, hooks: { commitRuntime(): Promise<void> }) => Promise<void>) {
  const scanner = new FakeScanner();
  const runtime = new FakeRuntime();
  const currentSettings = { ...DEFAULT_SETTINGS, migrationCompleted: true };
  const persisted: ContentIndexSettings[] = [];
  const transactions = {
    execute: execute ?? (async (_plan: SyncPlan, hooks: { commitRuntime(): Promise<void> }) => hooks.commitRuntime())
  };
  const app = { vault: {} };
  const coordinator = new SyncCoordinator(
    app as never,
    scanner as never,
    runtime as never,
    transactions as never,
    () => currentSettings,
    async (settings) => { persisted.push(structuredClone(settings)); }
  );
  return { coordinator, scanner, runtime, currentSettings, persisted };
}

test("preview selects deep or cached scanning and forwards forced paths", async () => {
  const { coordinator, scanner } = fixture();
  const forced = new Set(["A/note.md"]);
  await coordinator.preview("incremental", forced);
  await coordinator.preview("full");
  assert.equal(scanner.calls[0]?.options.deep, false);
  assert.equal(scanner.calls[0]?.options.forcePaths, forced);
  assert.equal(scanner.calls[1]?.options.deep, true);
});

test("migration preview converts a legacy runtime baseline", async () => {
  const { coordinator, scanner, runtime } = fixture();
  runtime.legacy = {
    files: {
      "A/note.md": {
        hash: "legacy",
        title: "人工标题",
        summary: "人工摘要",
        summary_status: "done",
        owner_index: "A/内容索引.md"
      }
    }
  };
  await coordinator.preview("migration");
  assert.equal(scanner.calls[0]?.previous?.topologyVersion, 1);
  assert.equal(scanner.calls[0]?.previous?.notes["A/note.md"]?.title, "人工标题");
});

test("successful run commits runtime and settings only through the transaction hook", async () => {
  const { coordinator, runtime, currentSettings, persisted } = fixture();
  const plan = await coordinator.run("full");
  assert.equal(runtime.savedState, plan.nextState);
  assert.equal(runtime.savedPlan, plan);
  assert.equal(currentSettings.lastSuccessfulSyncAt, plan.generatedAt);
  assert.equal(currentSettings.lastDeepMaintenanceAt, plan.generatedAt);
  assert.equal(currentSettings.migrationCompleted, true);
  assert.equal(persisted.length, 1);
  assert.deepEqual(runtime.logs.map((entry) => entry.event), ["plan", "success"]);
});

test("a concurrent run is rejected and the lock is released after failure", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const { coordinator, runtime } = fixture(async () => waiting);
  const first = coordinator.run("incremental");
  while (!coordinator.isRunning()) await Promise.resolve();
  await assert.rejects(coordinator.run("incremental"), /already running/u);
  release();
  await first;
  assert.equal(coordinator.isRunning(), false);

  const failing = fixture(async () => { throw new Error("disk failed"); });
  await assert.rejects(failing.coordinator.run("full"), /disk failed/u);
  assert.equal(failing.coordinator.isRunning(), false);
  assert.equal(failing.runtime.logs.at(-1)?.event, "failure");
  assert.equal(runtime.logs.at(-1)?.event, "success");
});
