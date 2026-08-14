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

function folderSetting(value: unknown, fallback: string[], name: string): string[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} 必须是路径字符串数组。`);
  }
  return [...new Set(value.map((item) => normalizeVaultPath(item as string)).filter(Boolean))].sort();
}

function booleanSetting(value: unknown, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${name} 必须是布尔值。`);
  return value;
}

function integerSetting(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(`${name} 必须是 ${minimum} 到 ${maximum} 之间的整数。`);
  }
  return Number(value);
}

function nullableString(value: unknown, fallback: string | null, name: string): string | null {
  if (value === undefined) return fallback;
  if (value !== null && typeof value !== "string") throw new Error(`${name} 必须是字符串或 null。`);
  return value;
}

function fileOpenModeSetting(value: unknown): ContentIndexSettings["fileOpenMode"] {
  const selected = value ?? DEFAULT_SETTINGS.fileOpenMode;
  if (selected === "replace" || selected === "tab" || selected === "split") return selected;
  throw new Error("fileOpenMode 必须是 replace、tab 或 split。");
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
    schemaVersion: 2,
    automaticIncrementalSync: booleanSetting(raw.automaticIncrementalSync, DEFAULT_SETTINGS.automaticIncrementalSync, "automaticIncrementalSync"),
    modifyDebounceMs: integerSetting(raw.modifyDebounceMs, DEFAULT_SETTINGS.modifyDebounceMs, 1_000, 300_000, "modifyDebounceMs"),
    structureDebounceMs: integerSetting(raw.structureDebounceMs, DEFAULT_SETTINGS.structureDebounceMs, 250, 300_000, "structureDebounceMs"),
    deepMaintenanceEnabled: booleanSetting(raw.deepMaintenanceEnabled, DEFAULT_SETTINGS.deepMaintenanceEnabled, "deepMaintenanceEnabled"),
    deepMaintenanceIntervalDays: integerSetting(raw.deepMaintenanceIntervalDays, DEFAULT_SETTINGS.deepMaintenanceIntervalDays, 1, 90, "deepMaintenanceIntervalDays"),
    noteCapacity: integerSetting(raw.noteCapacity, DEFAULT_SETTINGS.noteCapacity, 4, 100, "noteCapacity"),
    visibleItemCapacity: integerSetting(raw.visibleItemCapacity, DEFAULT_SETTINGS.visibleItemCapacity, 8, 150, "visibleItemCapacity"),
    maxNoteLift: integerSetting(raw.maxNoteLift, DEFAULT_SETTINGS.maxNoteLift, 0, 8, "maxNoteLift"),
    recentCount: integerSetting(raw.recentCount, DEFAULT_SETTINGS.recentCount, 0, 20, "recentCount"),
    markerColor: normalizeMarkerColor(raw.markerColor),
    excludedFolders: folderSetting(raw.excludedFolders, DEFAULT_SETTINGS.excludedFolders, "excludedFolders"),
    alwaysIndexFolders: folderSetting(raw.alwaysIndexFolders, DEFAULT_SETTINGS.alwaysIndexFolders, "alwaysIndexFolders"),
    chronologicalFolders: folderSetting(raw.chronologicalFolders, DEFAULT_SETTINGS.chronologicalFolders, "chronologicalFolders"),
    fileOpenMode: fileOpenModeSetting(raw.fileOpenMode),
    migrationCompleted: booleanSetting(raw.migrationCompleted, DEFAULT_SETTINGS.migrationCompleted, "migrationCompleted"),
    lastDeepMaintenanceAt: nullableString(raw.lastDeepMaintenanceAt, DEFAULT_SETTINGS.lastDeepMaintenanceAt, "lastDeepMaintenanceAt"),
    lastSuccessfulSyncAt: nullableString(raw.lastSuccessfulSyncAt, DEFAULT_SETTINGS.lastSuccessfulSyncAt, "lastSuccessfulSyncAt"),
    lastMaintenanceTaskKey: nullableString(raw.lastMaintenanceTaskKey, DEFAULT_SETTINGS.lastMaintenanceTaskKey, "lastMaintenanceTaskKey")
  };
}

export function deepMaintenanceDue(settings: ContentIndexSettings, now = Date.now()): boolean {
  if (!settings.deepMaintenanceEnabled) return false;
  if (!settings.lastDeepMaintenanceAt) return true;
  const last = Date.parse(settings.lastDeepMaintenanceAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= settings.deepMaintenanceIntervalDays * 86_400_000;
}
