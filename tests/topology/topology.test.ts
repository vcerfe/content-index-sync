import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { buildIndexTopology } from "../../src/domain/topology";

function notes(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}/note-${index + 1}.md`);
}

test("root and every first-level content directory are stable indexes", () => {
  const paths = new Set(["A/x.md", "B/deep/y.md", "C/d/e/z.md"]);
  const topology = buildIndexTopology(paths, DEFAULT_SETTINGS);
  assert.deepEqual([...topology.selectedDirectories].sort(), ["", "A", "B", "C"].sort());
  assert.equal(topology.ownerByNote.get("A/x.md"), "A/内容索引.md");
  assert.equal(topology.ownerByNote.get("B/deep/y.md"), "B/内容索引.md");
  assert.equal(topology.ownerByNote.get("C/d/e/z.md"), "C/内容索引.md");
});

test("an overloaded parent promotes its largest immediate real child", () => {
  const paths = new Set([...notes("A/x", 10), ...notes("A/y", 8)]);
  const topology = buildIndexTopology(paths, DEFAULT_SETTINGS);
  assert(topology.selectedDirectories.has("A/x"));
  assert(!topology.selectedDirectories.has("A/y"));
  assert.equal(topology.nodes.get("A/内容索引.md")?.ownedNotes.length, 8);
  assert.equal(topology.nodes.get("A/x/内容索引.md")?.ownedNotes.length, 10);
});

test("a forced deep directory gets a complete index navigation chain", () => {
  const settings = { ...DEFAULT_SETTINGS, alwaysIndexFolders: ["A/b/c"] };
  const topology = buildIndexTopology(new Set(["A/b/c/note.md"]), settings);
  assert.deepEqual([...topology.selectedDirectories].sort(), ["", "A", "A/b", "A/b/c"]);
  assert.equal(topology.ownerByNote.get("A/b/c/note.md"), "A/b/c/内容索引.md");
});

test("an indivisible leaf remains complete and is reported as overlong", () => {
  const topology = buildIndexTopology(new Set(notes("A/leaf", 18)), DEFAULT_SETTINGS);
  assert(topology.overlongIndexes.includes("A/leaf/内容索引.md"));
  assert.equal(topology.nodes.get("A/leaf/内容索引.md")?.ownedNotes.length, 18);
});
