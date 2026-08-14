import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { childEntryMap, renderIndex } from "../../src/domain/index-renderer";
import type { ContentIndexSettings, NoteRecord } from "../../src/domain/model";
import { buildIndexTopology } from "../../src/domain/topology";
import { validateIndexDocuments, validationFailureCount } from "../../src/domain/validator";
import { noteRecord } from "../helpers/fixtures";

function fixture(paths: string[], settings: ContentIndexSettings = DEFAULT_SETTINGS): {
  records: Map<string, NoteRecord>;
  documents: Map<string, string>;
  topology: ReturnType<typeof buildIndexTopology>;
} {
  const topology = buildIndexTopology(new Set(paths), settings);
  const records = new Map(paths.map((path) => [path, noteRecord(path, { ownerIndex: topology.ownerByNote.get(path) })]));
  const documents = new Map<string, string>();
  for (const [indexPath, node] of topology.nodes) {
    documents.set(indexPath, renderIndex({ node, records, allNodes: topology.nodes, settings, existing: null, existingChildEntries: childEntryMap([]) }));
  }
  return { records, documents, topology };
}

function validate(value: ReturnType<typeof fixture>, settings = DEFAULT_SETTINGS) {
  return validateIndexDocuments({
    sourceNotePaths: new Set(value.records.keys()),
    records: value.records,
    topology: value.topology,
    indexDocuments: value.documents,
    settings
  });
}

test("a rendered multi-level topology passes every validation category", () => {
  const settings = { ...DEFAULT_SETTINGS, alwaysIndexFolders: ["A/Child"] };
  const value = fixture(["A/direct.md", "A/Child/deep.md", "B/note.md"], settings);
  const result = validate(value, settings);
  assert.equal(validationFailureCount(result), 0);
  for (const [key, errors] of Object.entries(result)) {
    if (["sourceNotes", "indexes"].includes(key)) continue;
    assert.deepEqual(errors, [], key);
  }
});

test("coverage validation distinguishes missing, duplicate, and misplaced entries", () => {
  const settings = { ...DEFAULT_SETTINGS, alwaysIndexFolders: ["A/Child"] };
  const missing = fixture(["A/direct.md", "A/Child/deep.md"], settings);
  missing.documents.set("A/内容索引.md", missing.documents.get("A/内容索引.md")!.replace(/^1\. \[direct\].*\n/mu, ""));
  assert.deepEqual(validate(missing, settings).coverageMissing, ["A/direct.md"]);

  const duplicate = fixture(["A/direct.md", "A/Child/deep.md"], settings);
  duplicate.documents.set(
    "A/内容索引.md",
    duplicate.documents.get("A/内容索引.md")!.replace("## 全部笔记\n", "## 全部笔记\n\n1. [deep](Child/deep.md)：人工摘要\n")
  );
  assert.deepEqual(validate(duplicate, settings).duplicateCoverage, ["A/Child/deep.md"]);

  const misplaced = fixture(["A/Child/deep.md"], settings);
  misplaced.documents.set("A/Child/内容索引.md", misplaced.documents.get("A/Child/内容索引.md")!.replace(/^1\. \[deep\].*\n/mu, ""));
  misplaced.documents.set(
    "A/内容索引.md",
    misplaced.documents.get("A/内容索引.md")!.replace("## 全部笔记\n", "## 全部笔记\n\n1. [deep](Child/deep.md)：人工摘要\n")
  );
  assert.deepEqual(validate(misplaced, settings).misplacedCoverage, ["A/Child/deep.md"]);
});

test("navigation, broken links, numbering, and section damage are all surfaced", () => {
  const settings = { ...DEFAULT_SETTINGS, alwaysIndexFolders: ["A/Child"] };
  const value = fixture(["A/direct.md", "A/Child/deep.md"], settings);
  value.documents.set("内容索引.md", value.documents.get("内容索引.md")!.replace(/^- \[A\].*\n/mu, ""));
  value.documents.set(
    "A/内容索引.md",
    value.documents.get("A/内容索引.md")!
      .replace(/^- \[Child\].*\n/mu, "")
      .replace("## 全部笔记", "## 全部笔记\n\n3. [ghost](ghost.md)：摘要")
      .replace("## 内容说明", "## 损坏标题")
  );
  const result = validate(value, settings);
  assert(result.rootNavigationErrors.includes("root_children_not_first_level"));
  assert(result.childCoverageMissing.includes("A/Child/内容索引.md"));
  assert(result.brokenNoteLinks.includes("A/ghost.md"));
  assert(result.numberingErrors.includes("A/内容索引.md"));
  assert(result.sectionErrors.some((error) => error.includes("missing:description")));
  assert(validationFailureCount(result) >= 5);
});

test("a retained missing entry is not classified as a broken link", () => {
  const value = fixture(["A/live.md"]);
  value.records.set("A/missing.md", noteRecord("A/missing.md", {
    fileStatus: "missing",
    summaryStatus: "missing",
    summary: "INDEX_MISSING：旧摘要"
  }));
  value.documents.set(
    "A/内容索引.md",
    value.documents.get("A/内容索引.md")!.replace("## 全部笔记\n", "## 全部笔记\n\n1. [missing](missing.md)：INDEX_MISSING：旧摘要\n")
  );
  assert.equal(validate(value).brokenNoteLinks.includes("A/missing.md"), false);
});
