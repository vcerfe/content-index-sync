import assert from "node:assert/strict";
import test from "node:test";
import { parseDateFromPath } from "../../src/domain/dates";
import { parseMetadata, semanticText } from "../../src/domain/metadata";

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
