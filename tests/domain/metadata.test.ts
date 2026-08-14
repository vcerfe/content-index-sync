import assert from "node:assert/strict";
import test from "node:test";
import { parseDateFromOpeningBody, parseDateFromPath, parseDateValue } from "../../src/domain/dates";
import { indexFieldsHash, normalizeImportance, parseFrontmatter, parseMetadata, semanticText } from "../../src/domain/metadata";

test("date parsing handles the repository's dated title formats", () => {
  assert.equal(parseDateFromPath("Diary/2026-04-27｜标题.md"), "2026-04-27");
  assert.equal(parseDateFromPath("Diary/25-10-03｜标题.md"), "2025-10-03");
  assert.equal(parseDateFromPath("Diary/2026年4月8日 示例.md"), "2026-04-08");
});

test("metadata and semantic content are separated", () => {
  const before = `---\ntitle: 旧标题\nimportance: "B｜Medium"\n---\n# 正文标题\n正文内容\n`;
  const after = `---\ntitle: 新标题\nimportance: "A｜High"\n---\n# 正文标题\n正文内容\n`;
  assert.equal(semanticText(before), semanticText(after));
  const metadata = parseMetadata("A/note.md", after);
  assert.equal(metadata.automaticTitle, "新标题");
  assert.equal(metadata.importance, "A");
});

test("invalid calendar dates never enter recent-content metadata", () => {
  assert.equal(parseDateValue("2025-02-29"), null);
  assert.equal(parseDateValue("2024-02-29"), "2024-02-29");
  assert.equal(parseDateFromPath("2026-13-01.md"), null);
  assert.equal(parseDateFromOpeningBody("标题\n2026年4月31日\n正文"), null);
});

test("content dates follow frontmatter, path, then opening body priority", () => {
  const metadata = parseMetadata(
    "Diary/2026-08-02｜文件名.md",
    "---\ndate: 2026-08-03\ncreated: 2026-08-04\n---\n2026-08-05\n"
  );
  assert.equal(metadata.contentDate, "2026-08-03");
  assert.equal(parseMetadata("Diary/2026-08-02｜文件名.md", "2026-08-05\n").contentDate, "2026-08-02");
  assert.equal(parseMetadata("Diary/无日期.md", "说明\n2026-08-05\n").contentDate, "2026-08-05");
});

test("frontmatter and heading parsing handles CRLF, fenced examples, and unfinished YAML", () => {
  const parsed = parseFrontmatter("---\r\ntitle: '标题'\r\nempty:\r\n---\r\n正文\r\n");
  assert.equal(parsed.values.get("title"), "标题");
  assert.equal(parsed.values.has("empty"), false);
  assert.equal(parsed.body, "正文\n");
  assert.equal(parseMetadata("A/note.md", "```md\n# 示例标题\n```\n# 实际标题\n").automaticTitle, "实际标题");
  assert.equal(parseFrontmatter("---\ntitle: 未闭合\n正文").values.size, 0);
});

test("semantic hashes ignore all frontmatter and trailing whitespace but not body edits", () => {
  const before = "---\ntitle: 旧\ncustom: 1\n---\n正文  \n第二行\n";
  const metadataOnly = "---\ntitle: 新\ncustom: 2\n---\n正文\n第二行\r\n";
  const bodyEdit = "---\ntitle: 新\n---\n正文改变\n第二行\n";
  assert.equal(semanticText(before), semanticText(metadataOnly));
  assert.notEqual(semanticText(before), semanticText(bodyEdit));
  assert.notEqual(indexFieldsHash(parseMetadata("A/note.md", before)), indexFieldsHash(parseMetadata("A/note.md", metadataOnly)));
});

test("importance normalization accepts repository grades without inventing unknown values", () => {
  assert.equal(normalizeImportance("S｜Core"), "S");
  assert.equal(normalizeImportance("a | important"), "A");
  assert.equal(normalizeImportance("重要"), "重要");
  assert.equal(normalizeImportance(null), null);
});
