import type { ContentIndexSettings } from "../domain/model";
import { DEFAULT_MARKER_COLOR } from "../domain/constants";
import { normalizeVaultPath } from "../domain/path-utils";
import { normalizeMarkerColor } from "../domain/summary-markers";

export const DEFAULT_SETTINGS: ContentIndexSettings = {
  schemaVersion: 2,
  automaticIncrementalSync: true,
  modifyDebounceMs: 10_000,
  structureDebounceMs: 2_000,
  deepMaintenanceEnabled: true,
  deepMaintenanceIntervalDays: 7,
  noteCapacity: 15,
  visibleItemCapacity: 24,
  maxNoteLift: 2,
  recentCount: 3,
  markerColor: DEFAULT_MARKER_COLOR,
  excludedFolders: [],
  alwaysIndexFolders: [],
  chronologicalFolders: ["Diary"],
  fileOpenMode: "replace",
  migrationCompleted: false,
  lastDeepMaintenanceAt: null,
  lastSuccessfulSyncAt: null,
  lastMaintenanceTaskKey: null
};

interface LegacySettings {
  excludeFolders?: unknown;
  fileOpenMode?: unknown;
  lastRunAt?: unknown;
}

function normalizedFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map(normalizeVaultPath).filter(Boolean))].sort();
}

export function loadContentIndexSettings(value: unknown): ContentIndexSettings {
  const raw = value && typeof value === "object" ? value as Partial<ContentIndexSettings> & LegacySettings : {};
  if (raw.schemaVersion !== 2) {
    return {
      ...DEFAULT_SETTINGS,
      excludedFolders: normalizedFolders(raw.excludeFolders),
      fileOpenMode: ["replace", "tab", "split"].includes(String(raw.fileOpenMode))
        ? raw.fileOpenMode as ContentIndexSettings["fileOpenMode"]
        : DEFAULT_SETTINGS.fileOpenMode,
      lastSuccessfulSyncAt: typeof raw.lastRunAt === "string" && raw.lastRunAt ? raw.lastRunAt : null
    };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    schemaVersion: 2,
    markerColor: normalizeMarkerColor(raw.markerColor),
    excludedFolders: normalizedFolders(raw.excludedFolders),
    alwaysIndexFolders: normalizedFolders(raw.alwaysIndexFolders),
    chronologicalFolders: normalizedFolders(raw.chronologicalFolders)
  };
}

export function deepMaintenanceDue(settings: ContentIndexSettings, now = Date.now()): boolean {
  if (!settings.deepMaintenanceEnabled) return false;
  if (!settings.lastDeepMaintenanceAt) return true;
  const last = Date.parse(settings.lastDeepMaintenanceAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= settings.deepMaintenanceIntervalDays * 86_400_000;
}
