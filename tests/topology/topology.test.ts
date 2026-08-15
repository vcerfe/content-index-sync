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

test("maximum lift promotes deep branches even below note capacity", () => {
  const topology = buildIndexTopology(new Set(["A/b/c/d/note.md"]), { ...DEFAULT_SETTINGS, maxNoteLift: 1 });
  assert(topology.selectedDirectories.has("A/b"));
  assert(topology.selectedDirectories.has("A/b/c"));
  assert.equal(topology.ownerByNote.get("A/b/c/d/note.md"), "A/b/c/内容索引.md");
  assert.equal(topology.nodes.get("A/b/c/内容索引.md")?.maxManagedLift, 1);
});

test("visible child count can split a page before note capacity is reached", () => {
  const paths = new Set(Array.from({ length: 10 }, (_, index) => `A/branch-${index + 1}/note.md`));
  const topology = buildIndexTopology(paths, { ...DEFAULT_SETTINGS, noteCapacity: 100, visibleItemCapacity: 12 });
  assert(topology.selectedDirectories.has("A/branch-1"));
  assert.equal(topology.nodes.get("A/内容索引.md")?.visibleItemCount, 12);
  assert.equal(topology.nodes.get("A/内容索引.md")?.overlongReason, null);
});

test("topology is deterministic regardless of scanner insertion order", () => {
  const ordered = [...notes("A/甲", 17), ...notes("A/乙", 17), ...notes("B/深/层", 5)];
  const reversed = [...ordered].reverse();
  const left = buildIndexTopology(new Set(ordered), DEFAULT_SETTINGS);
  const right = buildIndexTopology(new Set(reversed), DEFAULT_SETTINGS);
  assert.deepEqual([...left.selectedDirectories].sort(), [...right.selectedDirectories].sort());
  assert.deepEqual([...left.ownerByNote].sort(), [...right.ownerByNote].sort());
  assert.deepEqual([...left.nodes].sort(), [...right.nodes].sort());
});

test("a large simulated vault assigns every note exactly once without exceeding lift", () => {
  const paths = new Set<string>();
  for (let area = 0; area < 12; area += 1) {
    for (let branch = 0; branch < 8; branch += 1) {
      for (let note = 0; note < 11; note += 1) paths.add(`Area-${area}/Branch-${branch}/Deep-${note % 3}/note-${note}.md`);
    }
  }
  const topology = buildIndexTopology(paths, DEFAULT_SETTINGS);
  assert.equal(topology.ownerByNote.size, paths.size);
  for (const [path, owner] of topology.ownerByNote) {
    assert(topology.nodes.has(owner), `${path} -> ${owner}`);
    const ownerDirectory = owner === "内容索引.md" ? "" : owner.slice(0, -"/内容索引.md".length);
    const noteDirectory = path.slice(0, path.lastIndexOf("/"));
    assert(noteDirectory === ownerDirectory || noteDirectory.startsWith(`${ownerDirectory}/`));
    assert(noteDirectory.split("/").length - ownerDirectory.split("/").filter(Boolean).length <= DEFAULT_SETTINGS.maxNoteLift);
  }
});
