import type { App, TAbstractFile, TFile } from "obsidian";
import type { ContentIndexSettings } from "../domain/model";
import { INDEX_FILENAME } from "../domain/constants";
import { isWithin, shouldSkipPath } from "../domain/path-utils";
import type { SyncCoordinator } from "./sync-coordinator";

export class EventScheduler {
  private timer: number | null = null;
  private readonly forcePaths = new Set<string>();
  private readonly renameHints = new Map<string, string>();

  constructor(
    private readonly app: App,
    private readonly coordinator: SyncCoordinator,
    private readonly getSettings: () => ContentIndexSettings,
    private readonly onError: (error: unknown) => void
  ) {}

  dispose(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.forcePaths.clear();
    this.renameHints.clear();
  }

  queueModify(file: TAbstractFile): void {
    if (this.isContentIndex(file)) {
      this.schedule(this.getSettings().modifyDebounceMs);
      return;
    }
    if (!this.acceptedFile(file)) return;
    this.forcePaths.add(file.path);
    this.schedule(this.getSettings().modifyDebounceMs);
  }

  queueCreateOrDelete(file: TAbstractFile): void {
    if (!this.acceptedPath(file.path)) return;
    if (file.path.toLowerCase().endsWith(".md") && !file.path.endsWith(`/${INDEX_FILENAME}`) && file.path !== INDEX_FILENAME) {
      this.forcePaths.add(file.path);
    }
    this.schedule(file.path.toLowerCase().endsWith(".md") ? this.getSettings().modifyDebounceMs : this.getSettings().structureDebounceMs);
  }

  queueRename(file: TAbstractFile, oldPath: string): void {
    if (!this.acceptedPath(oldPath) && !this.acceptedPath(file.path)) return;
    if ("extension" in file && file.extension === "md" && file.name !== INDEX_FILENAME) {
      this.renameHints.set(oldPath, file.path);
      this.forcePaths.add(file.path);
    } else if ("children" in file) {
      const newPrefix = `${file.path}/`;
      for (const markdown of this.app.vault.getMarkdownFiles()) {
        if (!markdown.path.startsWith(newPrefix) || markdown.name === INDEX_FILENAME) continue;
        const suffix = markdown.path.slice(newPrefix.length);
        this.renameHints.set(`${oldPath}/${suffix}`, markdown.path);
        this.forcePaths.add(markdown.path);
      }
    }
    this.schedule(this.getSettings().structureDebounceMs);
  }

  private acceptedFile(file: TAbstractFile): file is TFile {
    return "extension" in file && file.extension === "md" && file.name !== INDEX_FILENAME && this.acceptedPath(file.path);
  }

  private isContentIndex(file: TAbstractFile): file is TFile {
    return "extension" in file && file.extension === "md" && file.name === INDEX_FILENAME && this.acceptedPath(file.path);
  }

  private acceptedPath(path: string): boolean {
    const settings = this.getSettings();
    if (shouldSkipPath(path)) return false;
    return !settings.excludedFolders.some((folder) => isWithin(path, folder));
  }

  private schedule(delay: number): void {
    if (!this.getSettings().automaticIncrementalSync) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      if (!this.getSettings().automaticIncrementalSync) return;
      if (this.coordinator.isRunning()) {
        this.schedule(250);
        return;
      }
      const forcePaths = new Set(this.forcePaths);
      const renameHints = new Map(this.renameHints);
      this.forcePaths.clear();
      this.renameHints.clear();
      void this.coordinator.run("incremental", forcePaths, renameHints).catch(this.onError);
    }, Math.max(250, delay));
  }
}
