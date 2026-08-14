import assert from "node:assert/strict";
import test from "node:test";
import { externalIndexReferencesFromText } from "../../src/domain/link-references";

const indexes = ["内容索引.md", "A/内容索引.md", "A/Child/内容索引.md", "B/内容索引.md"];

test("external references recognize common Markdown and Obsidian wiki link forms", () => {
  const references = externalIndexReferencesFromText(indexes, new Map([
    ["A/note.md", "[父索引](内容索引.md)\n[[A/Child/内容索引|子索引]]\n"],
    ["B/deep/note.md", "[根索引](<../../内容索引.md#全部笔记>)\n[[B/内容索引.md#内容说明]]\n"]
  ]));
  assert.deepEqual(references.get("A/内容索引.md"), ["A/note.md"]);
  assert.deepEqual(references.get("A/Child/内容索引.md"), ["A/note.md"]);
  assert.deepEqual(references.get("B/内容索引.md"), ["B/deep/note.md"]);
  assert.deepEqual(references.get("内容索引.md"), ["B/deep/note.md"]);
});

test("references in fenced examples and remote URLs do not block index cleanup", () => {
  const references = externalIndexReferencesFromText(indexes, new Map([
    ["A/note.md", "```md\n[[A/Child/内容索引]]\n```\n[网站](https://example.com/内容索引.md)\n"]
  ]));
  assert.deepEqual(references, new Map());
});

test("reference sources are deduplicated across repeated links", () => {
  const references = externalIndexReferencesFromText(indexes, new Map([
    ["A/note.md", "[[A/Child/内容索引]] [[A/Child/内容索引.md|再次链接]]"]
  ]));
  assert.deepEqual(references.get("A/Child/内容索引.md"), ["A/note.md"]);
});
