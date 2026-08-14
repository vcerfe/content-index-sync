import type { ContentIndexSettings, SyncPlan, SyncTask } from "../domain/model";
import type { RuntimeRepository } from "../infrastructure/runtime-repository";

export interface ContentIndexPluginApi {
  settings: ContentIndexSettings;
  runtime: RuntimeRepository;
  saveSettings(): Promise<void>;
  updateMarkerColor(value: string): Promise<void>;
  runSync(kind: "incremental" | "full" | "migration", confirmedDeletedPaths?: ReadonlySet<string>): Promise<SyncPlan | null>;
  previewFullMaintenance(): Promise<SyncPlan | null>;
  openVaultFile(path: string): Promise<void>;
  openMaintenanceTask(task: SyncTask): Promise<void>;
  continueMaintenanceTask(): Promise<void>;
  openCurrentFileIndex(): Promise<void>;
  refreshMaintenanceView(): Promise<void>;
}
