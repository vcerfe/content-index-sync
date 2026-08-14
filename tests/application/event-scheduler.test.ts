import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { EventScheduler } from "../../src/application/event-scheduler";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import type { ContentIndexSettings } from "../../src/domain/model";

interface ScheduledCall {
  mode: string;
  forcePaths: Set<string>;
  renameHints: Map<string, string>;
}

class FakeTimers {
  private nextId = 1;
  readonly callbacks = new Map<number, () => void>();

  setTimeout = (callback: () => void): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.callbacks.set(id, callback);
    return id;
  };

  clearTimeout = (id: number): void => {
    this.callbacks.delete(id);
  };

  runNext(): void {
    const entry = this.callbacks.entries().next().value as [number, () => void] | undefined;
    assert(entry, "expected a scheduled callback");
    this.callbacks.delete(entry[0]);
    entry[1]();
  }
}

const originalWindow = globalThis.window;
let timers: FakeTimers;

before(() => {
  timers = new FakeTimers();
  globalThis.window = {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  } as never;
});

after(() => {
  globalThis.window = originalWindow;
});

function fixture(settings: ContentIndexSettings = { ...DEFAULT_SETTINGS }) {
  const calls: ScheduledCall[] = [];
  const errors: unknown[] = [];
  const coordinator = {
    running: false,
    isRunning(): boolean { return this.running; },
    async run(mode: string, forcePaths: Set<string>, renameHints: Map<string, string>): Promise<void> {
      calls.push({ mode, forcePaths, renameHints });
    }
  };
  const markdownFiles = [
    { path: "New/Sub/one.md", name: "one.md", extension: "md" },
    { path: "New/Sub/内容索引.md", name: "内容索引.md", extension: "md" },
    { path: "Elsewhere.md", name: "Elsewhere.md", extension: "md" }
  ];
  const app = { vault: { getMarkdownFiles: () => markdownFiles } };
  const scheduler = new EventScheduler(app as never, coordinator as never, () => settings, (error) => errors.push(error));
  return { scheduler, coordinator, calls, errors };
}

test("rapid note edits coalesce into one forced incremental scan", async () => {
  const { scheduler, calls } = fixture();
  scheduler.queueModify({ path: "A/one.md", name: "one.md", extension: "md" } as never);
  scheduler.queueModify({ path: "A/two.md", name: "two.md", extension: "md" } as never);
  assert.equal(timers.callbacks.size, 1);
  timers.runNext();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.mode, "incremental");
  assert.deepEqual([...calls[0]!.forcePaths].sort(), ["A/one.md", "A/two.md"]);
});

test("events arriving during a sync wait and are not lost", async () => {
  const { scheduler, coordinator, calls } = fixture();
  coordinator.running = true;
  scheduler.queueModify({ path: "A/during-sync.md", name: "during-sync.md", extension: "md" } as never);
  timers.runNext();
  assert.equal(calls.length, 0);
  assert.equal(timers.callbacks.size, 1);
  coordinator.running = false;
  timers.runNext();
  await Promise.resolve();
  assert.deepEqual([...calls[0]!.forcePaths], ["A/during-sync.md"]);
});

test("folder renames preserve every descendant note hint but exclude index files", async () => {
  const { scheduler, calls } = fixture();
  scheduler.queueRename({ path: "New/Sub", name: "Sub", children: [] } as never, "Old/Sub");
  timers.runNext();
  await Promise.resolve();
  assert.deepEqual([...calls[0]!.renameHints], [["Old/Sub/one.md", "New/Sub/one.md"]]);
  assert.deepEqual([...calls[0]!.forcePaths], ["New/Sub/one.md"]);
});

test("excluded, technical, non-Markdown, and index paths do not become source force paths", async () => {
  const configured = { ...DEFAULT_SETTINGS, excludedFolders: ["Private"] };
  const { scheduler, calls } = fixture(configured);
  scheduler.queueModify({ path: "Private/note.md", name: "note.md", extension: "md" } as never);
  scheduler.queueModify({ path: ".obsidian/internal.md", name: "internal.md", extension: "md" } as never);
  scheduler.queueModify({ path: "A/image.png", name: "image.png", extension: "png" } as never);
  scheduler.queueModify({ path: "A/内容索引.md", name: "内容索引.md", extension: "md" } as never);
  timers.runNext();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0]!.forcePaths], []);
});

test("automatic maintenance can be disabled and dispose cancels pending work", () => {
  const disabled = { ...DEFAULT_SETTINGS, automaticIncrementalSync: false };
  const first = fixture(disabled);
  first.scheduler.queueModify({ path: "A/note.md", name: "note.md", extension: "md" } as never);
  assert.equal(timers.callbacks.size, 0);

  const second = fixture();
  second.scheduler.queueModify({ path: "A/note.md", name: "note.md", extension: "md" } as never);
  assert.equal(timers.callbacks.size, 1);
  second.scheduler.dispose();
  assert.equal(timers.callbacks.size, 0);
});
