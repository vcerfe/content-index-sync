import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../../src/application/settings";
import { sha256 } from "../../src/domain/metadata";
import { VaultScanner } from "../../src/infrastructure/vault-scanner";
import { canonicalIndex, noteRecord, runtimeState } from "../helpers/fixtures";

async function withVault(run: (root: string, app: {
  vault: { adapter: { getBasePath(): string } };
  metadataCache: { resolvedLinks: Record<string, Record<string, number>> };
}) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "content-index-scanner-"));
  const app = {
    vault: { adapter: { getBasePath: () => root } },
    metadataCache: { resolvedLinks: {} as Record<string, Record<string, number>> }
  };
  try {
    await run(root, app);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function write(root: string, relativePath: string, text: string): Promise<void> {
  const target = path.join(root, ...relativePath.split("/"));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text, "utf8");
}

test("vault scanner rejects adapters without a desktop base path", () => {
  assert.throws(() => new VaultScanner({ vault: { adapter: {} } } as never), /desktop file-system adapter/u);
});

test("deep scan respects technical roots, gitignore, exclusions, and detects external links", async () => {
  await withVault(async (root, app) => {
    await write(root, ".gitignore", "Ignored/\n");
    await write(root, "A/note.md", "---\ntitle: 用户标题\nimportance: A｜High\n---\n正文\n");
    await write(root, "A/reference.md", "[[Old/内容索引|旧索引]]\n");
    await write(root, "Old/内容索引.md", canonicalIndex());
    await write(root, "Private/secret.md", "不应读取为内容笔记\n");
    await write(root, "Ignored/ignored.md", "不应读取\n");
    await write(root, "A/node_modules/pkg/readme.md", "不应读取\n");
    app.metadataCache.resolvedLinks = {
      "Private/navigation.md": { "Old/内容索引.md": 1 },
      "Old/内容索引.md": { "Old/内容索引.md": 1 }
    };

    const snapshot = await new VaultScanner(app as never).scan(
      { ...DEFAULT_SETTINGS, excludedFolders: ["Private"] },
      null,
      { deep: true }
    );
    assert.deepEqual(snapshot.notes.map((note) => note.path), ["A/note.md", "A/reference.md"]);
    assert.deepEqual([...snapshot.indexes.keys()], ["Old/内容索引.md"]);
    assert.equal(snapshot.notes[0]?.automaticTitle, "用户标题");
    assert.equal(snapshot.notes[0]?.importance, "A");
    assert.deepEqual(snapshot.externalIndexReferences.get("Old/内容索引.md"), ["A/reference.md", "Private/navigation.md"]);
  });
});

test("incremental scan reuses stable cache fields unless an event forces a reread", async () => {
  await withVault(async (root, app) => {
    const text = "# 实际标题\n正文\n";
    await write(root, "A/note.md", text);
    await write(root, "Old/内容索引.md", canonicalIndex());
    const stat = await fs.stat(path.join(root, "A", "note.md"));
    const cached = noteRecord("A/note.md", {
      rawHash: "cached-raw",
      semanticHash: "cached-semantic",
      indexFieldsHash: "cached-fields",
      size: stat.size,
      mtime: stat.mtimeMs,
      title: "人工缓存标题",
      titleSource: "index-manual"
    });
    app.metadataCache.resolvedLinks = { "A/note.md": { "Old/内容索引.md": 1 } };
    const scanner = new VaultScanner(app as never);

    const reused = await scanner.scan(DEFAULT_SETTINGS, runtimeState([cached]), { deep: false });
    assert.equal(reused.notes[0]?.rawHash, "cached-raw");
    assert.equal(reused.notes[0]?.automaticTitle, "人工缓存标题");
    assert.deepEqual(reused.externalIndexReferences.get("Old/内容索引.md"), ["A/note.md"]);

    const forced = await scanner.scan(DEFAULT_SETTINGS, runtimeState([cached]), {
      deep: false,
      forcePaths: new Set(["A/note.md"])
    });
    assert.equal(forced.notes[0]?.rawHash, sha256(text));
    assert.equal(forced.notes[0]?.automaticTitle, "实际标题");
  });
});
