import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { buildSyncPlan } from "../../src/domain/planner";
import type { RuntimeState, ScannedNote } from "../../src/domain/model";

function scanned(path: string, hash: string): ScannedNote {
  return {
    path,
    rawHash: hash,
    semanticHash: `semantic-${hash}`,
    indexFieldsHash: `fields-${hash}`,
    size: 10,
    mtime: 10,
    automaticTitle: "自动标题",
    automaticTitleSource: "filename",
    importance: "A",
    contentRole: "reference",
    sourceType: "original",
    contentDate: "2026-08-13"
  };
}

function stateFor(path: string, hash: string, summary = "人工摘要"): RuntimeState {
  return {
    schemaVersion: 2,
    topologyVersion: 2,
    generatedAt: "2026-08-01T00:00:00Z",
    notes: {
      [path]: {
        path,
        rawHash: hash,
        semanticHash: `semantic-${hash}`,
        indexFieldsHash: `fields-${hash}`,
        size: 10,
        mtime: 10,
        ownerIndex: "A/内容索引.md",
        fileStatus: "present",
        summaryStatus: "done",
        summary,
        title: "人工标题",
        titleSource: "index-manual",
        importance: "A",
        contentRole: "reference",
        sourceType: "original",
        contentDate: "2026-08-01",
        activityAt: "2026-08-01T00:00:00Z",
        activitySource: "observed",
        firstSeenAt: "2026-08-01T00:00:00Z",
        lastSeenAt: "2026-08-01T00:00:00Z"
      }
    }
  };
}

function v2Index(notePath = "note.md", summary = "人工摘要"): string {
  return `# A 内容索引\n\n## 内容说明\n\n<!-- CONTENT-INDEX:BEGIN description -->\nINDEX_TODO\n<!-- CONTENT-INDEX:END description -->\n\n## 目录概览\n\n<!-- CONTENT-INDEX:BEGIN overview -->\nx\n<!-- CONTENT-INDEX:END overview -->\n\n## 重要内容\n\n<!-- CONTENT-INDEX:BEGIN important -->\n<!-- CONTENT-INDEX:END important -->\n\n## 最近新增或更新\n\n<!-- CONTENT-INDEX:BEGIN recent -->\n<!-- CONTENT-INDEX:END recent -->\n\n## 子目录\n\n<!-- CONTENT-INDEX:BEGIN children -->\n<!-- CONTENT-INDEX:END children -->\n\n## 全部笔记\n\n<!-- CONTENT-INDEX:BEGIN notes -->\n1. [人工标题](${notePath})：${summary}\n<!-- CONTENT-INDEX:END notes -->\n`;
}

test("migration preserves a v1 manual title and summary without false review", () => {
  const oldIndex = `# A 内容索引\n\nINDEX_TODO\n\n## 子文件夹\n\n<!-- INDEX:BEGIN children -->\n<!-- INDEX:END children -->\n\n## 笔记\n\n<!-- INDEX:BEGIN notes -->\n1. [人工标题](note.md)：人工摘要\n<!-- INDEX:END notes -->\n`;
  const legacyBaseline: RuntimeState = {
    schemaVersion: 2,
    topologyVersion: 1,
    generatedAt: "2026-08-01T00:00:00Z",
    notes: {
      "A/note.md": {
        path: "A/note.md",
        rawHash: "old-raw",
        semanticHash: "old-raw",
        indexFieldsHash: "",
        size: 10,
        mtime: 0,
        ownerIndex: "A/内容索引.md",
        fileStatus: "present",
        summaryStatus: "done",
        summary: "人工摘要",
        title: "人工标题",
        titleSource: "index-manual",
        importance: null,
        contentRole: null,
        sourceType: null,
        contentDate: null,
        activityAt: "2026-08-01T00:00:00Z",
        activitySource: "observed",
        firstSeenAt: "2026-08-01T00:00:00Z",
        lastSeenAt: "2026-08-01T00:00:00Z"
      }
    }
  };
  const plan = buildSyncPlan({
    mode: "migration",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [scanned("A/note.md", "new-raw")],
    existingIndexes: new Map([["A/内容索引.md", oldIndex]]),
    previousState: legacyBaseline,
    settings: DEFAULT_SETTINGS
  });
  const record = plan.nextState.notes["A/note.md"];
  assert.equal(record?.title, "人工标题");
  assert.equal(record?.summary, "人工摘要");
  assert.equal(record?.summaryStatus, "done");
  assert.equal(plan.validation.coverageMissing.length, 0);
});

test("a missing note remains in its index until explicitly confirmed", () => {
  const state: RuntimeState = {
    schemaVersion: 2,
    topologyVersion: 2,
    generatedAt: "2026-08-01T00:00:00Z",
    notes: {
      "A/missing.md": {
        path: "A/missing.md",
        rawHash: "hash",
        semanticHash: "semantic",
        indexFieldsHash: "fields",
        size: 10,
        mtime: 10,
        ownerIndex: "A/内容索引.md",
        fileStatus: "present",
        summaryStatus: "done",
        summary: "保留摘要",
        title: "缺失笔记",
        titleSource: "index-manual",
        importance: null,
        contentRole: null,
        sourceType: null,
        contentDate: null,
        activityAt: "2026-08-01T00:00:00Z",
        activitySource: "observed",
        firstSeenAt: "2026-08-01T00:00:00Z",
        lastSeenAt: "2026-08-01T00:00:00Z"
      }
    }
  };
  const oldIndex = `# A 内容索引\n\n<!-- CONTENT-INDEX:BEGIN description -->\nINDEX_TODO\n<!-- CONTENT-INDEX:END description -->\n<!-- CONTENT-INDEX:BEGIN overview -->\nx\n<!-- CONTENT-INDEX:END overview -->\n<!-- CONTENT-INDEX:BEGIN important -->\n<!-- CONTENT-INDEX:END important -->\n<!-- CONTENT-INDEX:BEGIN recent -->\n<!-- CONTENT-INDEX:END recent -->\n<!-- CONTENT-INDEX:BEGIN children -->\n<!-- CONTENT-INDEX:END children -->\n<!-- CONTENT-INDEX:BEGIN notes -->\n1. [缺失笔记](missing.md)：保留摘要\n<!-- CONTENT-INDEX:END notes -->\n`;
  const plan = buildSyncPlan({
    mode: "full",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [scanned("A/live.md", "live")],
    existingIndexes: new Map([["A/内容索引.md", oldIndex]]),
    previousState: state,
    settings: DEFAULT_SETTINGS
  });
  const missing = plan.nextState.notes["A/missing.md"];
  assert.equal(missing?.summaryStatus, "missing");
  assert.match(
    plan.writes.find((write) => write.path === "A/内容索引.md")?.afterText ?? "",
    /<font color="#ff0000">INDEX_MISSING<\/font>：保留摘要/u
  );
});

test("a unique hash move preserves title, summary, and activity time", () => {
  const plan = buildSyncPlan({
    mode: "incremental",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [scanned("A/new.md", "same")],
    existingIndexes: new Map([["A/内容索引.md", v2Index("old.md")]]),
    previousState: stateFor("A/old.md", "same"),
    settings: DEFAULT_SETTINGS
  });
  const moved = plan.nextState.notes["A/new.md"];
  assert.equal(plan.movedFiles.get("A/old.md"), "A/new.md");
  assert.equal(moved?.title, "人工标题");
  assert.equal(moved?.summary, "人工摘要");
  assert.equal(moved?.activityAt, "2026-08-01T00:00:00Z");
  assert.equal(moved?.previousPath, "A/old.md");
});

test("a meaningful body change marks a finished summary for review", () => {
  const current = scanned("A/note.md", "new");
  current.indexFieldsHash = "fields-old";
  const plan = buildSyncPlan({
    mode: "incremental",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [current],
    existingIndexes: new Map([["A/内容索引.md", v2Index()]]),
    previousState: stateFor("A/note.md", "old"),
    settings: DEFAULT_SETTINGS
  });
  const changed = plan.nextState.notes["A/note.md"];
  assert.equal(changed?.summaryStatus, "review");
  assert.equal(changed?.summary, "INDEX_REVIEW：人工摘要");
  assert.equal(changed?.activityAt, "2026-08-13T00:00:00Z");
});

test("an index-field-only change refreshes recent activity without invalidating the summary", () => {
  const current = scanned("A/note.md", "old");
  current.indexFieldsHash = "fields-new";
  const plan = buildSyncPlan({
    mode: "incremental",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [current],
    existingIndexes: new Map([["A/内容索引.md", v2Index()]]),
    previousState: stateFor("A/note.md", "old"),
    settings: DEFAULT_SETTINGS
  });
  const changed = plan.nextState.notes["A/note.md"];
  assert.equal(changed?.summaryStatus, "done");
  assert.equal(changed?.summary, "人工摘要");
  assert.equal(changed?.activityAt, "2026-08-13T00:00:00Z");
});

test("a marked 2.0 index migrates to pure headings without losing manual fields", () => {
  const plan = buildSyncPlan({
    mode: "full",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [scanned("A/note.md", "old")],
    existingIndexes: new Map([["A/内容索引.md", v2Index()]]),
    previousState: stateFor("A/note.md", "old"),
    settings: DEFAULT_SETTINGS
  });
  const target = plan.writes.find((write) => write.path === "A/内容索引.md")?.afterText ?? "";
  assert.doesNotMatch(target, /<!--\s*CONTENT-INDEX/u);
  assert.match(target, /^## 内容说明$/mu);
  assert.match(target, /1\. \[人工标题\]\(note\.md\)：人工摘要/u);
  assert.equal(plan.validation.sectionErrors.length, 0);
});

test("a confirmed deletion removes the missing record", () => {
  const plan = buildSyncPlan({
    mode: "full",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [],
    existingIndexes: new Map([["A/内容索引.md", v2Index()]]),
    previousState: stateFor("A/note.md", "old"),
    settings: DEFAULT_SETTINGS,
    confirmedDeletedPaths: new Set(["A/note.md"])
  });
  assert.equal(plan.nextState.notes["A/note.md"], undefined);
  assert.deepEqual(plan.missingFiles, []);
});

test("obsolete indexes with custom content are never deleted automatically", () => {
  const plan = buildSyncPlan({
    mode: "full",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [],
    existingIndexes: new Map([["A/内容索引.md", `${v2Index()}\n我的保留内容\n`]]),
    previousState: null,
    settings: DEFAULT_SETTINGS
  });
  assert.deepEqual(plan.deletions, []);
  assert.equal(plan.blockedDeletions[0]?.path, "A/内容索引.md");
});

test("legacy indexes with custom content are never rewritten automatically", () => {
  const legacy = `# A 内容索引\n\n我的保留内容\n\n## 子文件夹\n\n<!-- INDEX:BEGIN children -->\n<!-- INDEX:END children -->\n\n## 笔记\n\n<!-- INDEX:BEGIN notes -->\n1. [人工标题](note.md)：人工摘要\n<!-- INDEX:END notes -->\n`;
  const plan = buildSyncPlan({
    mode: "migration",
    now: "2026-08-13T00:00:00Z",
    scannedNotes: [scanned("A/note.md", "old")],
    existingIndexes: new Map([["A/内容索引.md", legacy]]),
    previousState: stateFor("A/note.md", "old"),
    settings: DEFAULT_SETTINGS
  });
  assert.equal(plan.blockedChanges[0]?.path, "A/内容索引.md");
  assert.equal(plan.writes.some((write) => write.path === "A/内容索引.md"), false);
});
