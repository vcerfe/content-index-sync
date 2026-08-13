import ignore, { type Ignore } from "ignore";
import { type App, TFile } from "obsidian";
import { INDEX_FILENAME } from "../domain/constants";
import type { ContentIndexSettings, NoteRecord, RuntimeState, ScannedNote } from "../domain/model";
import { indexFieldsHash, parseMetadata, semanticText, sha256 } from "../domain/metadata";
import { isWithin, normalizeVaultPath, shouldSkipPath } from "../domain/path-utils";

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
  constructor(private readonly app: App) {}

  private async ignoreMatcher(): Promise<Ignore> {
    const matcher = ignore();
    const file = this.app.vault.getFileByPath(".gitignore");
    if (file) matcher.add(await this.app.vault.cachedRead(file));
    return matcher;
  }

  private included(path: string, settings: ContentIndexSettings, matcher: Ignore): boolean {
    const normalized = normalizeVaultPath(path);
    if (!normalized || shouldSkipPath(normalized)) return false;
    if (settings.excludedFolders.some((folder) => isWithin(normalized, folder))) return false;
    return !matcher.ignores(normalized);
  }

  private cachedScannedNote(file: TFile, record: NoteRecord): ScannedNote {
    return {
      path: file.path,
      rawHash: record.rawHash,
      semanticHash: record.semanticHash,
      indexFieldsHash: record.indexFieldsHash,
      size: file.stat.size,
      mtime: file.stat.mtime,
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
    const previous = previousState?.notes ?? {};
    const files = this.app.vault.getMarkdownFiles().sort((left, right) => left.path.localeCompare(right.path));
    for (const file of files) {
      if (file.name === INDEX_FILENAME) {
        if (this.included(file.path, settings, matcher)) indexes.set(file.path, await this.app.vault.read(file));
        continue;
      }
      if (!this.included(file.path, settings, matcher)) continue;
      const old = previous[file.path];
      const forced = options.forcePaths?.has(file.path) ?? false;
      if (!options.deep && !forced && old && old.fileStatus === "present" && old.size === file.stat.size && old.mtime === file.stat.mtime) {
        notes.push(this.cachedScannedNote(file, old));
        continue;
      }
      const text = await this.app.vault.read(file);
      const metadata = parseMetadata(file.path, text);
      notes.push({
        path: file.path,
        rawHash: sha256(text),
        semanticHash: sha256(semanticText(text)),
        indexFieldsHash: indexFieldsHash(metadata),
        size: file.stat.size,
        mtime: file.stat.mtime,
        ...metadata
      });
    }
    return { notes, indexes, externalIndexReferences: this.externalIndexReferences(indexes) };
  }

  private externalIndexReferences(indexes: ReadonlyMap<string, string>): Map<string, string[]> {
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
}
