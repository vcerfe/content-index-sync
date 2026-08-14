import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS, loadContentIndexSettings } from "../../src/application/settings";
import { KNOWN_MARKERS } from "../../src/domain/constants";
import { addSummaryMarker, parseIndex, removeSummaryMarker, resolveIndexLink, summaryStatus } from "../../src/domain/index-parser";
import { childEntryMap, renderIndex } from "../../src/domain/index-renderer";
import type { NoteRecord } from "../../src/domain/model";
import { normalizeSummaryPresentation, renderSummaryPresentation } from "../../src/domain/summary-markers";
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

test("marker color settings accept six-digit hex colors and expose invalid values", () => {
  assert.equal(loadContentIndexSettings({ schemaVersion: 2 }).markerColor, "#ff0000");
  assert.equal(loadContentIndexSettings({ ...DEFAULT_SETTINGS, markerColor: "#3A6BC2" }).markerColor, "#3a6bc2");
  assert.throws(
    () => loadContentIndexSettings({ ...DEFAULT_SETTINGS, markerColor: "red" }),
    /#rrggbb/u
  );
});

test("every maintenance marker migrates from an old color to the configured color", () => {
  for (const marker of KNOWN_MARKERS) {
    const oldPresentation = `<font color="#884422">${marker}</font>：原摘要`;
    assert.equal(normalizeSummaryPresentation(oldPresentation), `${marker}：原摘要`);
    assert.equal(
      renderSummaryPresentation(oldPresentation, "#3366cc"),
      `<font color="#3366cc">${marker}</font>：原摘要`
    );
  }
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
  assert.equal(parsed.format, "v2");
  assert.deepEqual(parsed.sectionErrors, []);
  assert.equal(parsed.noteEntries.length, 3);
  assert.deepEqual(parsed.noteEntries.map((entry) => entry.displayedNumber), [1, 2, 3]);
  assert.equal(parsed.description, "INDEX_TODO");
  assert.equal(parsed.noteEntries.find((entry) => entry.title === "甲")?.summary, "INDEX_TODO");
  assert.match(text, /## 重要内容[\s\S]*\[直属\]/u);
  assert.match(text, /## 最近新增或更新[\s\S]*\[甲\]/u);
  assert.doesNotMatch(text, /<!--\s*CONTENT-INDEX/u);
  assert.match(text, /- \*\*x\*\*（本页收录，1 篇）：<font color="#ff0000">INDEX_TODO<\/font>/u);
  assert.equal(renderIndex({
    node,
    records,
    allNodes: topology.nodes,
    settings: DEFAULT_SETTINGS,
    existing: parsed,
    existingChildEntries: childEntryMap([parsed])
  }), text);

  const customColorText = renderIndex({
    node,
    records,
    allNodes: topology.nodes,
    settings: { ...DEFAULT_SETTINGS, markerColor: "#3366cc" },
    existing: parsed,
    existingChildEntries: childEntryMap([parsed])
  });
  assert.match(customColorText, /<font color="#3366cc">INDEX_TODO<\/font>/u);
  assert.doesNotMatch(customColorText, /<font color="#ff0000">INDEX_TODO<\/font>/u);
  const customParsed = parseIndex("A/内容索引.md", customColorText);
  assert.equal(customParsed.description, "INDEX_TODO");
  assert.equal(customParsed.noteEntries.find((entry) => entry.title === "甲")?.summary, "INDEX_TODO");
  assert.equal(renderIndex({
    node,
    records,
    allNodes: topology.nodes,
    settings: { ...DEFAULT_SETTINGS, markerColor: "#3366cc" },
    existing: customParsed,
    existingChildEntries: childEntryMap([customParsed])
  }), customColorText);
});

test("numbered headings remain valid management boundaries and are preserved", () => {
  const paths = new Set(["A/x/one.md"]);
  const topology = buildIndexTopology(paths, DEFAULT_SETTINGS);
  const records = new Map<string, NoteRecord>([
    ["A/x/one.md", record("A/x/one.md", "甲", "人工摘要", "A", "2026-08-03T00:00:00Z")]
  ]);
  const node = topology.nodes.get("A/内容索引.md");
  assert(node);
  const plain = renderIndex({ node, records, allNodes: topology.nodes, settings: DEFAULT_SETTINGS, existing: null, existingChildEntries: childEntryMap([]) });
  const numbered = plain
    .replace("## 内容说明", "## 1 内容说明")
    .replace("## 目录概览", "## 2 目录概览")
    .replace("## 重要内容", "## 3 重要内容")
    .replace("## 最近新增或更新", "## 4 最近新增或更新")
    .replace("## 子目录", "## 5 子目录")
    .replace("## 全部笔记", "## 6 全部笔记")
    .replace("### x", "### 6.1 x");
  const existing = parseIndex("A/内容索引.md", numbered);
  assert.equal(existing.format, "v2");
  assert.deepEqual(existing.sectionErrors, []);
  assert.equal(existing.noteEntries[0]?.targetPath, "A/x/one.md");
  const updated = renderIndex({
    node,
    records,
    allNodes: topology.nodes,
    settings: DEFAULT_SETTINGS,
    existing,
    existingChildEntries: childEntryMap([existing])
  });
  assert.match(updated, /^## 1 内容说明$/mu);
  assert.match(updated, /^## 6 全部笔记$/mu);
  assert.match(updated, /^### 6\.1 x$/mu);
  assert.doesNotMatch(updated, /CONTENT-INDEX/u);
});

test("a malformed legacy directory marker cannot crash parsing", () => {
  const text = `# A 内容索引\n\n## 子目录\n\n<!-- CONTENT-INDEX:BEGIN children -->\n- [Child](#Child)（1 篇）：INDEX_TODO <!-- CONTENT-INDEX:DIR A/%E4%ZZ -->\n<!-- CONTENT-INDEX:END children -->\n\n## 全部笔记\n\n<!-- CONTENT-INDEX:BEGIN notes -->\n<!-- CONTENT-INDEX:END notes -->\n`;
  const parsed = parseIndex("A/内容索引.md", text);
  assert.equal(parsed.format, "v2_marked");
  assert.equal(parsed.childEntries[0]?.directoryPath, "A/%E4%ZZ");
});

test("an empty final notes section is idempotent", () => {
  const topology = buildIndexTopology(new Set(), DEFAULT_SETTINGS);
  const node = topology.nodes.get("内容索引.md");
  assert(node);
  const first = renderIndex({
    node,
    records: new Map(),
    allNodes: topology.nodes,
    settings: DEFAULT_SETTINGS,
    existing: null,
    existingChildEntries: childEntryMap([])
  });
  const parsed = parseIndex("内容索引.md", first);
  const second = renderIndex({
    node,
    records: new Map(),
    allNodes: topology.nodes,
    settings: DEFAULT_SETTINGS,
    existing: parsed,
    existingChildEntries: childEntryMap([parsed])
  });
  assert.equal(second, first);
});

test("standard-looking headings inside code fences are ignored", () => {
  const text = `# A 内容索引\n\n\`\`\`md\n## 内容说明\n伪区域\n\`\`\`\n\n## 内容说明\n真实说明\n\n## 目录概览\n概览\n\n## 重要内容\n\n## 最近新增或更新\n\n## 子目录\n\n## 全部笔记\n`;
  const parsed = parseIndex("A/内容索引.md", text);
  assert.equal(parsed.format, "v2");
  assert.deepEqual(parsed.sectionErrors, []);
  assert.equal(parsed.description, "真实说明");
  assert.deepEqual(parsed.unmanagedContent, ["```md", "## 内容说明", "伪区域", "```"]);
});

test("missing, duplicate, and reordered standard sections are explicit validation errors", () => {
  const duplicate = `# A\n\n## 内容说明\n一\n\n## 内容说明\n二\n\n## 目录概览\n\n## 重要内容\n\n## 子目录\n\n## 最近新增或更新\n\n## 全部笔记\n`;
  const errors = parseIndex("A/内容索引.md", duplicate).sectionErrors;
  assert(errors.includes("duplicate:description"));
  assert(errors.includes("invalid:section_order"));
});

test("index links reject vault escapes and decode angle-bracket paths", () => {
  assert.equal(resolveIndexLink("A/B/内容索引.md", "<../有%20空格.md>"), "A/有 空格.md");
  assert.equal(resolveIndexLink("内容索引.md", "../outside.md"), null);
  assert.equal(resolveIndexLink("A/内容索引.md", "https://example.com/note.md"), null);
});

test("summary status transitions normalize colored markers without nesting", () => {
  const colored = '<font color="#123456">INDEX_REVIEW</font>：旧摘要';
  assert.equal(summaryStatus(colored), "review");
  assert.equal(addSummaryMarker("INDEX_MISSING", colored), "INDEX_MISSING：旧摘要");
  assert.equal(removeSummaryMarker("INDEX_REVIEW", colored), "旧摘要");
  assert.equal(renderSummaryPresentation("正文提到 INDEX_TODO 但不是状态", "#3366cc"), "正文提到 INDEX_TODO 但不是状态");
});

test("a valid index rewrite preserves content outside the six managed sections", () => {
  const topology = buildIndexTopology(new Set(["A/note.md"]), DEFAULT_SETTINGS);
  const node = topology.nodes.get("A/内容索引.md");
  assert(node);
  const records = new Map([["A/note.md", record("A/note.md", "新标题", "新摘要", null, "2026-08-01T00:00:00Z")]]);
  const initial = renderIndex({ node, records, allNodes: topology.nodes, settings: DEFAULT_SETTINGS, existing: null, existingChildEntries: new Map() });
  const customized = `${initial.trimEnd()}\n\n# 我的附加导航\n\n保留这段个人内容。\n`;
  const parsed = parseIndex("A/内容索引.md", customized);
  assert.deepEqual(parsed.unmanagedContent, ["# 我的附加导航", "保留这段个人内容。"]) ;
  const updated = renderIndex({ node, records, allNodes: topology.nodes, settings: DEFAULT_SETTINGS, existing: parsed, existingChildEntries: new Map() });
  assert.match(updated, /# 我的附加导航\n\n保留这段个人内容。/u);
});

test("rendering escapes user titles and formats links containing Markdown punctuation", () => {
  const path = "A/子 目录/note (draft)#1.md";
  const topology = buildIndexTopology(new Set([path]), DEFAULT_SETTINGS);
  const node = topology.nodes.get("A/内容索引.md");
  assert(node);
  const records = new Map([[path, record(path, "标题 [草稿]", "摘要", null, "2026-08-01T00:00:00Z")]]);
  const text = renderIndex({ node, records, allNodes: topology.nodes, settings: DEFAULT_SETTINGS, existing: null, existingChildEntries: new Map() });
  assert.match(text, /\[标题 \\\[草稿\\\]\]\(<子 目录\/note \(draft\)#1\.md>\)/u);
  assert.equal(parseIndex("A/内容索引.md", text).noteEntries[0]?.targetPath, path);
});
