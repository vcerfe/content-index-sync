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
  assert.match(plan.writes.find((write) => write.path === "A/内容索引.md")?.afterText ?? "", /INDEX_MISSING：保留摘要/u);
});
