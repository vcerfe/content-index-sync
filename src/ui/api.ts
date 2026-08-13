import type { ContentIndexSettings, SyncPlan } from "../domain/model";
import type { RuntimeRepository } from "../infrastructure/runtime-repository";

export interface ContentIndexPluginApi {
  settings: ContentIndexSettings;
  runtime: RuntimeRepository;
  saveSettings(): Promise<void>;
  runSync(kind: "incremental" | "full" | "migration", confirmedDeletedPaths?: ReadonlySet<string>): Promise<SyncPlan | null>;
  previewFullMaintenance(): Promise<SyncPlan | null>;
  openVaultFile(path: string): Promise<void>;
  openCurrentFileIndex(): Promise<void>;
  refreshMaintenanceView(): Promise<void>;
}
