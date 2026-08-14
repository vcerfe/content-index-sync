import assert from "node:assert/strict";
import test from "node:test";
import {
  ancestorsInclusive,
  immediateChildBranch,
  isWithin,
  normalizeVaultPath,
  relativePath,
  shouldSkipPath
} from "../../src/domain/path-utils";

test("vault paths normalize Windows separators and dot segments", () => {
  assert.equal(normalizeVaultPath("A\\B/./C/../note.md"), "A/B/note.md");
  assert.equal(normalizeVaultPath("//A///B//"), "A/B");
  assert.throws(() => normalizeVaultPath("../outside.md"), /escapes vault root/u);
  assert.throws(() => normalizeVaultPath("A/../../outside.md"), /escapes vault root/u);
});

test("scope checks use path segments instead of string prefixes", () => {
  assert.equal(isWithin("A/note.md", "A"), true);
  assert.equal(isWithin("A-long/note.md", "A"), false);
  assert.equal(isWithin("A", "A"), true);
  assert.equal(isWithin("A", ""), true);
});

test("relative links and ancestor chains stay inside the vault", () => {
  assert.equal(relativePath("A/B", "A/C/有 空格.md"), "../C/有 空格.md");
  assert.equal(relativePath("", "根目录.md"), "根目录.md");
  assert.deepEqual(ancestorsInclusive("A/B/C"), ["", "A", "A/B", "A/B/C"]);
  assert.equal(immediateChildBranch("A", "A/B/C"), "A/B");
  assert.equal(immediateChildBranch("A", "AB/C"), null);
});

test("technical directories and non-content roots are skipped at every depth", () => {
  for (const path of [
    ".obsidian/plugins/x.md",
    "A/node_modules/pkg/readme.md",
    "A/.cache/result.md",
    "Private/private.md",
    "tests/fixture.md"
  ]) assert.equal(shouldSkipPath(path), true, path);
  assert.equal(shouldSkipPath("A/normal.note.md"), false);
  assert.equal(shouldSkipPath("my-tests/fixture.md"), false);
});
