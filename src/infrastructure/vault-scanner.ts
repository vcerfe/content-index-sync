import { promises as fs } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import type { App, FileSystemAdapter } from "obsidian";
import { INDEX_FILENAME } from "../domain/constants";
import type { ContentIndexSettings, NoteRecord, RuntimeState, ScannedNote } from "../domain/model";
import { indexFieldsHash, parseMetadata, semanticText, sha256 } from "../domain/metadata";
import { externalIndexReferencesFromText } from "../domain/link-references";
import { basename, isWithin, normalizeVaultPath, shouldSkipPath } from "../domain/path-utils";

export interface ScanOptions {
  deep: boolean;
  forcePaths?: ReadonlySet<string>;
}

export interface VaultSnapshot {
  notes: ScannedNote[];
  indexes: Map<string, string>;
  externalIndexReferences: Map<string, string[]>;
}

export class VaultScanner {
  private readonly vaultPath: string;

  constructor(private readonly app: App) {
    const adapter = app.vault.adapter as Partial<FileSystemAdapter>;
    if (typeof adapter.getBasePath !== "function") {
      throw new Error("Content Index Sync 2.0 requires Obsidian's desktop file-system adapter.");
    }
    this.vaultPath = adapter.getBasePath();
  }

  private absolutePath(relativePath: string): string {
    const target = path.resolve(this.vaultPath, ...normalizeVaultPath(relativePath).split("/"));
    const relative = path.relative(this.vaultPath, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Path escapes vault root: ${relativePath}`);
    return target;
  }

  private async walk(directory = this.vaultPath): Promise<string[]> {
    const files: string[] = [];
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const fullPath = path.join(directory, entry.name);
      const relativePath = normalizeVaultPath(path.relative(this.vaultPath, fullPath));
      if (entry.isSymbolicLink() || shouldSkipPath(relativePath)) continue;
      if (entry.isDirectory()) files.push(...await this.walk(fullPath));
      else if (entry.isFile()) files.push(relativePath);
    }
    return files;
  }

  private async ignoreMatcher(): Promise<Ignore> {
    const matcher = ignore();
    try {
      matcher.add(await fs.readFile(path.join(this.vaultPath, ".gitignore"), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return matcher;
  }

  private included(relativePath: string, settings: ContentIndexSettings, matcher: Ignore): boolean {
    const normalized = normalizeVaultPath(relativePath);
    if (!normalized.toLowerCase().endsWith(".md") || shouldSkipPath(normalized)) return false;
    if (settings.excludedFolders.some((folder) => isWithin(normalized, folder))) return false;
    return !matcher.ignores(normalized);
  }

  private cachedScannedNote(relativePath: string, size: number, mtime: number, record: NoteRecord): ScannedNote {
    return {
      path: relativePath,
      rawHash: record.rawHash,
      semanticHash: record.semanticHash,
      indexFieldsHash: record.indexFieldsHash,
      size,
      mtime,
      automaticTitle: record.title,
      automaticTitleSource: record.titleSource === "index-manual" ? "filename" : record.titleSource,
      importance: record.importance,
      contentRole: record.contentRole,
      sourceType: record.sourceType,
      contentDate: record.contentDate
    };
  }

  async scan(
    settings: ContentIndexSettings,
    previousState: RuntimeState | null,
    options: ScanOptions
  ): Promise<VaultSnapshot> {
    const matcher = await this.ignoreMatcher();
    const notes: ScannedNote[] = [];
    const indexes = new Map<string, string>();
    const sourceTexts = new Map<string, string>();
    const previous = previousState?.notes ?? {};
    for (const relativePath of await this.walk()) {
      if (!this.included(relativePath, settings, matcher)) continue;
      const absolutePath = this.absolutePath(relativePath);
      if (basename(relativePath) === INDEX_FILENAME) {
        indexes.set(relativePath, await fs.readFile(absolutePath, "utf8"));
        continue;
      }
      const stat = await fs.stat(absolutePath);
      const old = previous[relativePath];
      const forced = options.forcePaths?.has(relativePath) ?? false;
      if (!options.deep && !forced && old && old.fileStatus === "present" && old.size === stat.size && old.mtime === stat.mtimeMs) {
        notes.push(this.cachedScannedNote(relativePath, stat.size, stat.mtimeMs, old));
        continue;
      }
      const text = await fs.readFile(absolutePath, "utf8");
      sourceTexts.set(relativePath, text);
      const metadata = parseMetadata(relativePath, text);
      notes.push({
        path: relativePath,
        rawHash: sha256(text),
        semanticHash: sha256(semanticText(text)),
        indexFieldsHash: indexFieldsHash(metadata),
        size: stat.size,
        mtime: stat.mtimeMs,
        ...metadata
      });
    }
    const externalIndexReferences = options.deep
      ? this.mergeExternalIndexReferences(
        externalIndexReferencesFromText(indexes.keys(), sourceTexts),
        this.externalIndexReferencesFromCache(indexes)
      )
      : this.externalIndexReferencesFromCache(indexes);
    return { notes, indexes, externalIndexReferences };
  }

  private externalIndexReferencesFromCache(indexes: ReadonlyMap<string, string>): Map<string, string[]> {
    const references = new Map<string, string[]>();
    const indexPaths = new Set(indexes.keys());
    for (const [source, destinations] of Object.entries(this.app.metadataCache.resolvedLinks)) {
      if (indexPaths.has(source)) continue;
      for (const destination of Object.keys(destinations)) {
        if (!indexPaths.has(destination)) continue;
        const sources = references.get(destination) ?? [];
        sources.push(source);
        references.set(destination, sources);
      }
    }
    return references;
  }

  private mergeExternalIndexReferences(...maps: ReadonlyMap<string, string[]>[]): Map<string, string[]> {
    const merged = new Map<string, Set<string>>();
    for (const references of maps) {
      for (const [indexPath, sources] of references) {
        const values = merged.get(indexPath) ?? new Set<string>();
        for (const source of sources) values.add(source);
        merged.set(indexPath, values);
      }
    }
    return new Map([...merged].map(([indexPath, sources]) => [indexPath, [...sources].sort()]));
  }
}
