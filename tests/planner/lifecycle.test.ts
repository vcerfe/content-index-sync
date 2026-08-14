import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { parseIndex } from "../../src/domain/index-parser";
import { buildSyncPlan } from "../../src/domain/planner";
import { noteRecord, runtimeState, scannedNote } from "../helpers/fixtures";

const now = "2026-08-14T00:00:00.000Z";

test("an unresolved missing note survives every sync until path-level confirmation", () => {
  const old = noteRecord("A/missing.md", { summary: "人工摘要", title: "缺失笔记" });
  const first = buildSyncPlan({
    mode: "full",
    now,
    scannedNotes: [scannedNote("A/live.md")],
    existingIndexes: new Map(),
    previousState: runtimeState([old]),
    settings: DEFAULT_SETTINGS
  });
  const missingAfterFirst = first.nextState.notes[old.path];
  assert.equal(missingAfterFirst?.summaryStatus, "missing");

  const second = buildSyncPlan({
    mode: "incremental",
    now: "2026-08-15T00:00:00.000Z",
    scannedNotes: [scannedNote("A/live.md")],
    existingIndexes: new Map(first.writes.map((write) => [write.path, write.afterText])),
    previousState: first.nextState,
    settings: DEFAULT_SETTINGS
  });
  assert.equal(second.nextState.notes[old.path]?.summaryStatus, "missing");
  assert(second.tasks.some((task) => task.status === "missing" && task.sourceNote === old.path));

  const confirmed = buildSyncPlan({
    mode: "full",
    now: "2026-08-16T00:00:00.000Z",
    scannedNotes: [scannedNote("A/live.md")],
    existingIndexes: new Map(second.writes.map((write) => [write.path, write.afterText])),
    previousState: second.nextState,
    settings: DEFAULT_SETTINGS,
    confirmedDeletedPaths: new Set([old.path])
  });
  assert.equal(confirmed.nextState.notes[old.path], undefined);
  assert.equal(confirmed.tasks.some((task) => task.sourceNote === old.path), false);
});

test("a previously missing note that reappears at the same path restores its summary", () => {
  const missing = noteRecord("A/note.md", {
    fileStatus: "missing",
    summaryStatus: "missing",
    summary: "INDEX_MISSING：人工摘要"
  });
  const plan = buildSyncPlan({
    mode: "incremental",
    now,
    scannedNotes: [scannedNote("A/note.md")],
    existingIndexes: new Map(),
    previousState: runtimeState([missing]),
    settings: DEFAULT_SETTINGS
  });
  assert.equal(plan.nextState.notes[missing.path]?.fileStatus, "present");
  assert.equal(plan.nextState.notes[missing.path]?.summaryStatus, "done");
  assert.equal(plan.nextState.notes[missing.path]?.summary, "人工摘要");
});

test("ambiguous duplicate hashes never guess a move", () => {
  const oldA = noteRecord("A/old-a.md", { rawHash: "same" });
  const oldB = noteRecord("A/old-b.md", { rawHash: "same" });
  const plan = buildSyncPlan({
    mode: "incremental",
    now,
    scannedNotes: [scannedNote("A/new.md", { rawHash: "same" })],
    existingIndexes: new Map(),
    previousState: runtimeState([oldA, oldB]),
    settings: DEFAULT_SETTINGS
  });
  assert.equal(plan.movedFiles.size, 0);
  assert.equal(plan.nextState.notes["A/new.md"]?.summaryStatus, "todo");
  assert.equal(plan.nextState.notes["A/old-a.md"]?.summaryStatus, "missing");
  assert.equal(plan.nextState.notes["A/old-b.md"]?.summaryStatus, "missing");
});

test("an explicit Obsidian rename hint preserves identity even with a simultaneous body change", () => {
  const old = noteRecord("A/old.md", { rawHash: "before", semanticHash: "semantic-before", summary: "旧摘要" });
  const plan = buildSyncPlan({
    mode: "incremental",
    now,
    scannedNotes: [scannedNote("A/new.md", { rawHash: "after", semanticHash: "semantic-after" })],
    existingIndexes: new Map(),
    previousState: runtimeState([old]),
    settings: DEFAULT_SETTINGS,
    renameHints: new Map([["A/old.md", "A/new.md"]])
  });
  assert.equal(plan.movedFiles.get("A/old.md"), "A/new.md");
  assert.equal(plan.nextState.notes["A/new.md"]?.summary, "INDEX_REVIEW：旧摘要");
  assert.equal(plan.nextState.notes["A/new.md"]?.previousPath, "A/old.md");
});

test("an existing manual entry is the baseline when runtime state is absent", () => {
  const existing = `# A 内容索引\n\n## 内容说明\n人工说明\n\n## 目录概览\n概览\n\n## 重要内容\n\n## 最近新增或更新\n\n## 子目录\n\n## 全部笔记\n\n1. [人工标题](note.md)：人工摘要\n`;
  const plan = buildSyncPlan({
    mode: "full",
    now,
    scannedNotes: [scannedNote("A/note.md")],
    existingIndexes: new Map([["A/内容索引.md", existing]]),
    previousState: null,
    settings: DEFAULT_SETTINGS
  });
  assert.equal(plan.nextState.notes["A/note.md"]?.title, "人工标题");
  assert.equal(plan.nextState.notes["A/note.md"]?.summary, "人工摘要");
  assert.equal(plan.nextState.notes["A/note.md"]?.summaryStatus, "done");
});

test("an external wiki-link reference blocks deletion of an obsolete index", () => {
  const obsolete = `# Old\n\n## 内容说明\n说明\n\n## 目录概览\n概览\n\n## 重要内容\n\n## 最近新增或更新\n\n## 子目录\n\n## 全部笔记\n`;
  const plan = buildSyncPlan({
    mode: "full",
    now,
    scannedNotes: [],
    existingIndexes: new Map([["Old/内容索引.md", obsolete]]),
    previousState: null,
    settings: DEFAULT_SETTINGS,
    externalIndexReferences: new Map([["Old/内容索引.md", ["A/navigation.md"]]])
  });
  assert.deepEqual(plan.deletions, []);
  assert.deepEqual(plan.blockedDeletions[0], { path: "Old/内容索引.md", reasons: ["仍被 1 篇笔记引用"] });
});

test("a converged plan is idempotent across state, indexes, and tasks", () => {
  const initial = buildSyncPlan({
    mode: "full",
    now,
    scannedNotes: [scannedNote("A/one.md"), scannedNote("A/deep/two.md")],
    existingIndexes: new Map(),
    previousState: null,
    settings: DEFAULT_SETTINGS
  });
  const documents = new Map(initial.writes.map((write) => [write.path, write.afterText]));
  const stable = buildSyncPlan({
    mode: "incremental",
    now: "2026-08-15T00:00:00.000Z",
    scannedNotes: [scannedNote("A/one.md"), scannedNote("A/deep/two.md")],
    existingIndexes: documents,
    previousState: initial.nextState,
    settings: DEFAULT_SETTINGS
  });
  assert.equal(stable.writes.length, 0);
  assert.equal(stable.deletions.length, 0);
  assert.deepEqual(stable.tasks.map((task) => task.status), ["todo", "todo"]);
  for (const text of documents.values()) assert.deepEqual(parseIndex("index.md", text).sectionErrors, []);
});
