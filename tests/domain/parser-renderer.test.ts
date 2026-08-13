import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { parseIndex } from "../../src/domain/index-parser";
import { childEntryMap, renderIndex } from "../../src/domain/index-renderer";
import type { NoteRecord } from "../../src/domain/model";
import { buildIndexTopology } from "../../src/domain/topology";

function record(path: string, title: string, summary: string, importance: string | null, activityAt: string): NoteRecord {
  return {
    path,
    rawHash: path,
    semanticHash: path,
    indexFieldsHash: path,
    size: 1,
    mtime: 1,
    ownerIndex: "A/内容索引.md",
    fileStatus: "present",
    summaryStatus: summary === "INDEX_TODO" ? "todo" : "done",
    summary,
    title,
    titleSource: "index-manual",
    importance,
    contentRole: null,
    sourceType: null,
    contentDate: null,
    activityAt,
    activitySource: "observed",
    firstSeenAt: activityAt,
    lastSeenAt: activityAt
  };
}

test("v1 entries with angle links and summaries are parsed", () => {
  const text = `# A 内容索引\n\nINDEX_TODO\n\n## 子文件夹\n\n<!-- INDEX:BEGIN children -->\n- [Child](Child/内容索引.md)（2 篇）：子目录说明\n<!-- INDEX:END children -->\n\n## 笔记\n\n<!-- INDEX:BEGIN notes -->\n1. [Old](<A note.md>)：人工摘要\n<!-- INDEX:END notes -->\n`;
  const parsed = parseIndex("A/内容索引.md", text);
  assert.equal(parsed.format, "v1");
  assert.equal(parsed.noteEntries[0]?.targetPath, "A/A note.md");
  assert.equal(parsed.noteEntries[0]?.summary, "人工摘要");
  assert.equal(parsed.childEntries[0]?.directoryPath, "A/Child");
  assert.deepEqual(parsed.unmanagedContent, []);
});

test("content outside legacy managed structure is identified as user content", () => {
  const text = `# A 内容索引\n\nINDEX_TODO\n\n我的人工说明\n\n## 子文件夹\n\n<!-- INDEX:BEGIN children -->\n<!-- INDEX:END children -->\n\n## 笔记\n\n<!-- INDEX:BEGIN notes -->\n<!-- INDEX:END notes -->\n`;
  assert.deepEqual(parseIndex("A/内容索引.md", text).unmanagedContent, ["我的人工说明"]);
});

test("v2 renderer keeps continuous numbering and separates shortcut links", () => {
  const paths = new Set(["A/direct.md", "A/x/one.md", "A/y/two.md"]);
  const topology = buildIndexTopology(paths, DEFAULT_SETTINGS);
  const records = new Map<string, NoteRecord>([
    ["A/direct.md", record("A/direct.md", "直属", "直属摘要", "S", "2026-08-01T00:00:00Z")],
    ["A/x/one.md", record("A/x/one.md", "甲", "INDEX_TODO", "A", "2026-08-03T00:00:00Z")],
    ["A/y/two.md", record("A/y/two.md", "乙", "乙摘要", "B", "2026-08-02T00:00:00Z")]
  ]);
  const node = topology.nodes.get("A/内容索引.md");
  assert(node);
  const text = renderIndex({ node, records, allNodes: topology.nodes, settings: DEFAULT_SETTINGS, existing: null, existingChildEntries: childEntryMap([]) });
  const parsed = parseIndex("A/内容索引.md", text);
  assert.equal(parsed.noteEntries.length, 3);
  assert.deepEqual(parsed.noteEntries.map((entry) => entry.displayedNumber), [1, 2, 3]);
  assert.match(text, /## 重要内容[\s\S]*\[直属\]/u);
  assert.match(text, /## 最近新增或更新[\s\S]*\[甲\]/u);
});
