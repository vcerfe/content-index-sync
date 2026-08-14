import assert from "node:assert/strict";
import test from "node:test";
import { TransactionService } from "../../src/application/transaction-service";
import { sha256 } from "../../src/domain/metadata";
import type { TransactionRecord } from "../../src/domain/model";
import { emptyValidation, syncPlan } from "../helpers/fixtures";

interface FakeFile { path: string }

class FakeApp {
  readonly files = new Map<string, string>();
  readonly trashed: string[] = [];
  readonly vault = {
    getFileByPath: (path: string): FakeFile | null => this.files.has(path) ? { path } : null,
    getAbstractFileByPath: (path: string): FakeFile | null => this.files.has(path) ? { path } : null,
    read: async (file: FakeFile): Promise<string> => {
      const text = this.files.get(file.path);
      if (text === undefined) throw new Error(`missing: ${file.path}`);
      return text;
    },
    create: async (path: string, text: string): Promise<FakeFile> => {
      if (this.files.has(path)) throw new Error(`exists: ${path}`);
      this.files.set(path, text);
      return { path };
    },
    process: async (file: FakeFile, update: (current: string) => string): Promise<string> => {
      const current = this.files.get(file.path);
      if (current === undefined) throw new Error(`missing: ${file.path}`);
      const next = update(current);
      this.files.set(file.path, next);
      return next;
    }
  };
  readonly fileManager = {
    trashFile: async (file: FakeFile): Promise<void> => {
      if (!this.files.delete(file.path)) throw new Error(`missing: ${file.path}`);
      this.trashed.push(file.path);
    }
  };
}

class FakeRuntime {
  readonly saved: TransactionRecord[] = [];
  incomplete: TransactionRecord[] = [];

  async saveTransaction(transaction: TransactionRecord): Promise<void> {
    this.saved.push(structuredClone(transaction));
  }

  async loadIncompleteTransactions(): Promise<TransactionRecord[]> {
    return structuredClone(this.incomplete);
  }

  lastStatus(): TransactionRecord["status"] | undefined {
    return this.saved.at(-1)?.status;
  }
}

function service(app: FakeApp, runtime: FakeRuntime): TransactionService {
  return new TransactionService(app as never, runtime as never);
}

function hooks(overrides: Partial<{
  validateWrittenTarget(): Promise<void>;
  validateFinalVault(): Promise<void>;
  commitRuntime(): Promise<void>;
}> = {}) {
  return {
    validateWrittenTarget: async (): Promise<void> => undefined,
    validateFinalVault: async (): Promise<void> => undefined,
    commitRuntime: async (): Promise<void> => undefined,
    ...overrides
  };
}

test("a successful transaction creates, updates, deletes, validates, and commits in order", async () => {
  const app = new FakeApp();
  app.files.set("update.md", "before");
  app.files.set("delete.md", "obsolete");
  const runtime = new FakeRuntime();
  const events: string[] = [];
  await service(app, runtime).execute(syncPlan({
    writes: [
      { path: "create.md", beforeText: null, afterText: "created" },
      { path: "update.md", beforeText: "before", afterText: "after" }
    ],
    deletions: ["delete.md"]
  }), hooks({
    validateWrittenTarget: async () => { events.push("written"); },
    validateFinalVault: async () => { events.push("final"); },
    commitRuntime: async () => { events.push("runtime"); }
  }));
  assert.deepEqual(Object.fromEntries(app.files), { "update.md": "after", "create.md": "created" });
  assert.deepEqual(app.trashed, ["delete.md"]);
  assert.deepEqual(events, ["written", "final", "runtime"]);
  assert.equal(runtime.lastStatus(), "committed");
});

test("blocked or invalid plans perform no filesystem writes", async () => {
  for (const plan of [
    syncPlan({ blockedDeletions: [{ path: "x.md", reasons: ["custom"] }] }),
    syncPlan({ blockedChanges: [{ path: "x.md", reasons: ["custom"] }] }),
    syncPlan({ validation: emptyValidation({ coverageMissing: ["note.md"] }) })
  ]) {
    const app = new FakeApp();
    const runtime = new FakeRuntime();
    await assert.rejects(service(app, runtime).execute(plan, hooks()));
    assert.equal(runtime.saved.length, 0);
    assert.equal(app.files.size, 0);
  }
});

test("written-state validation failure rolls every applied operation back", async () => {
  const app = new FakeApp();
  app.files.set("update.md", "before");
  const runtime = new FakeRuntime();
  await assert.rejects(service(app, runtime).execute(syncPlan({
    writes: [
      { path: "create.md", beforeText: null, afterText: "created" },
      { path: "update.md", beforeText: "before", afterText: "after" }
    ]
  }), hooks({ validateWrittenTarget: async () => { throw new Error("validation failed"); } })), /validation failed/u);
  assert.deepEqual(Object.fromEntries(app.files), { "update.md": "before" });
  assert.equal(runtime.lastStatus(), "rolled_back");
});

test("final validation or runtime commit failure restores trashed indexes", async () => {
  for (const failingHook of ["validateFinalVault", "commitRuntime"] as const) {
    const app = new FakeApp();
    app.files.set("delete.md", "obsolete");
    const runtime = new FakeRuntime();
    await assert.rejects(service(app, runtime).execute(
      syncPlan({ deletions: ["delete.md"] }),
      hooks({ [failingHook]: async () => { throw new Error(`${failingHook} failed`); } })
    ));
    assert.equal(app.files.get("delete.md"), "obsolete");
    assert.equal(runtime.lastStatus(), "rolled_back");
  }
});

test("a user edit before update is preserved while independent writes still roll back", async () => {
  const app = new FakeApp();
  app.files.set("update.md", "user edit after preview");
  const runtime = new FakeRuntime();
  await assert.rejects(service(app, runtime).execute(syncPlan({
    writes: [
      { path: "create.md", beforeText: null, afterText: "created" },
      { path: "update.md", beforeText: "preview text", afterText: "generated" }
    ]
  }), hooks()), /automatic rollback also failed/u);
  assert.equal(app.files.get("update.md"), "user edit after preview");
  assert.equal(app.files.has("create.md"), false);
  assert.equal(runtime.lastStatus(), "failed");
});

test("a user edit before deletion blocks trashing and rolls back other writes", async () => {
  const app = new FakeApp();
  app.files.set("update.md", "before");
  app.files.set("delete.md", "preview text");
  const runtime = new FakeRuntime();
  await assert.rejects(service(app, runtime).execute(syncPlan({
    writes: [{ path: "update.md", beforeText: "before", afterText: "after" }],
    deletions: ["delete.md"]
  }), hooks({
    validateWrittenTarget: async () => { app.files.set("delete.md", "user edit after preview"); }
  })), /automatic rollback also failed/u);
  assert.equal(app.files.get("delete.md"), "user edit after preview");
  assert.equal(app.files.get("update.md"), "before");
  assert.deepEqual(app.trashed, []);
  assert.equal(runtime.lastStatus(), "failed");
});

test("startup recovery leaves prepared transactions untouched and reverses writing transactions", async () => {
  const app = new FakeApp();
  app.files.set("prepared.md", "unchanged");
  app.files.set("update.md", "after");
  const runtime = new FakeRuntime();
  runtime.incomplete = [
    {
      id: "1",
      status: "prepared",
      createdAt: "2026-08-01T00:00:00Z",
      operations: [{ path: "prepared.md", kind: "update", beforeText: "unchanged", afterText: "never written", beforeHash: sha256("unchanged"), afterHash: sha256("never written") }]
    },
    {
      id: "2",
      status: "writing",
      createdAt: "2026-08-02T00:00:00Z",
      operations: [{ path: "update.md", kind: "update", beforeText: "before", afterText: "after", beforeHash: sha256("before"), afterHash: sha256("after") }]
    }
  ];
  assert.equal(await service(app, runtime).recoverIncompleteTransactions(), 2);
  assert.equal(app.files.get("prepared.md"), "unchanged");
  assert.equal(app.files.get("update.md"), "before");
  assert(runtime.saved.some((transaction) => transaction.id === "1" && transaction.status === "rolled_back"));
  assert(runtime.saved.some((transaction) => transaction.id === "2" && transaction.status === "rolled_back"));
});
