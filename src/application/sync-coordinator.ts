import type { App } from "obsidian";
import { buildSyncPlan } from "../domain/planner";
import type { ContentIndexSettings, SyncMode, SyncPlan } from "../domain/model";
import { parseIndex } from "../domain/index-parser";
import { validateIndexDocuments, validationFailureCount } from "../domain/validator";
import type { RuntimeRepository } from "../infrastructure/runtime-repository";
import type { VaultScanner } from "../infrastructure/vault-scanner";
import type { TransactionService } from "./transaction-service";
import { convertLegacyState } from "./legacy-migration";

export class SyncCoordinator {
  private running = false;

  constructor(
    private readonly app: App,
    private readonly scanner: VaultScanner,
    private readonly runtime: RuntimeRepository,
    private readonly transactions: TransactionService,
    private readonly getSettings: () => ContentIndexSettings,
    private readonly persistSettings: (settings: ContentIndexSettings) => Promise<void>
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  async preview(
    mode: SyncMode,
    forcePaths: ReadonlySet<string> = new Set(),
    renameHints: ReadonlyMap<string, string> = new Map(),
    confirmedDeletedPaths: ReadonlySet<string> = new Set()
  ): Promise<SyncPlan> {
    const settings = this.getSettings();
    const now = new Date().toISOString();
    let previousState = await this.runtime.loadState();
    if (!previousState && mode === "migration") previousState = convertLegacyState(await this.runtime.loadLegacyState(), now);
    const snapshot = await this.scanner.scan(settings, previousState, {
      deep: mode !== "incremental",
      forcePaths
    });
    return buildSyncPlan({
      mode,
      now,
      scannedNotes: snapshot.notes,
      existingIndexes: snapshot.indexes,
      previousState,
      settings,
      renameHints: new Map(renameHints),
      confirmedDeletedPaths,
      externalIndexReferences: snapshot.externalIndexReferences
    });
  }

  async run(
    mode: SyncMode,
    forcePaths: ReadonlySet<string> = new Set(),
    renameHints: ReadonlyMap<string, string> = new Map(),
    confirmedDeletedPaths: ReadonlySet<string> = new Set()
  ): Promise<SyncPlan> {
    if (this.running) throw new Error("Another Content Index Sync task is already running.");
    this.running = true;
    try {
      const plan = await this.preview(mode, forcePaths, renameHints, confirmedDeletedPaths);
      await this.runtime.appendLog({ event: "plan", mode, summary: this.planSummary(plan) });
      await this.transactions.execute(plan, {
        validateWrittenTarget: async () => this.validateAppliedPlan(plan, false),
        validateFinalVault: async () => this.validateAppliedPlan(plan, true),
        commitRuntime: async () => {
          await this.runtime.saveState(plan.nextState);
          await this.runtime.saveTasks(plan);
          const settings = this.getSettings();
          settings.lastSuccessfulSyncAt = plan.generatedAt;
          if (mode !== "incremental") settings.lastDeepMaintenanceAt = plan.generatedAt;
          settings.migrationCompleted = true;
          await this.persistSettings(settings);
        }
      });
      await this.runtime.appendLog({ event: "success", mode, summary: this.planSummary(plan) });
      return plan;
    } catch (error) {
      await this.runtime.appendLog({ event: "failure", mode, error: error instanceof Error ? error.stack ?? error.message : String(error) });
      throw error;
    } finally {
      this.running = false;
    }
  }

  private async validateAppliedPlan(plan: SyncPlan, requireDeleted: boolean): Promise<void> {
    const documents = new Map<string, string>();
    for (const indexPath of plan.topology.nodes.keys()) {
      const file = this.app.vault.getFileByPath(indexPath);
      if (!file) throw new Error(`Expected index is missing after write: ${indexPath}`);
      documents.set(indexPath, await this.app.vault.read(file));
    }
    if (requireDeleted) {
      for (const indexPath of plan.deletions) {
        if (this.app.vault.getAbstractFileByPath(indexPath)) throw new Error(`Obsolete index still exists: ${indexPath}`);
      }
    }
    const records = new Map(Object.entries(plan.nextState.notes));
    const sourceNotes = new Set([...records].filter(([, record]) => record.fileStatus === "present").map(([path]) => path));
    const result = validateIndexDocuments({
      sourceNotePaths: sourceNotes,
      records,
      topology: plan.topology,
      indexDocuments: documents,
      settings: this.getSettings()
    });
    if (validationFailureCount(result) > 0) throw new Error(`Applied indexes failed validation: ${JSON.stringify(result)}`);
    for (const text of documents.values()) parseIndex("validation.md", text);
  }

  planSummary(plan: SyncPlan): Record<string, number> {
    return {
      notes: plan.validation.sourceNotes,
      indexes: plan.validation.indexes,
      writes: plan.writes.length,
      deletions: plan.deletions.length,
      blockedDeletions: plan.blockedDeletions.length,
      blockedChanges: plan.blockedChanges.length,
      newFiles: plan.newFiles.length,
      changedFiles: plan.changedFiles.length,
      missingFiles: plan.missingFiles.length,
      movedFiles: plan.movedFiles.size,
      tasks: plan.tasks.length,
      validationFailures: validationFailureCount(plan.validation)
    };
  }
}
