import { DEFAULT_SETTINGS } from "../../src/application/settings";
import type {
  ContentIndexSettings,
  NoteRecord,
  RuntimeState,
  ScannedNote,
  SyncPlan,
  ValidationResult
} from "../../src/domain/model";
import { buildIndexTopology } from "../../src/domain/topology";

export function settings(overrides: Partial<ContentIndexSettings> = {}): ContentIndexSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

export function scannedNote(path: string, overrides: Partial<ScannedNote> = {}): ScannedNote {
  return {
    path,
    rawHash: `raw:${path}`,
    semanticHash: `semantic:${path}`,
    indexFieldsHash: `fields:${path}`,
    size: path.length,
    mtime: 1,
    automaticTitle: path.split("/").at(-1)?.replace(/\.md$/u, "") ?? path,
    automaticTitleSource: "filename",
    importance: null,
    contentRole: null,
    sourceType: null,
    contentDate: null,
    ...overrides
  };
}

export function noteRecord(path: string, overrides: Partial<NoteRecord> = {}): NoteRecord {
  const now = "2026-08-01T00:00:00.000Z";
  return {
    path,
    rawHash: `raw:${path}`,
    semanticHash: `semantic:${path}`,
    indexFieldsHash: `fields:${path}`,
    size: path.length,
    mtime: 1,
    ownerIndex: path.includes("/") ? `${path.split("/")[0]}/内容索引.md` : "内容索引.md",
    fileStatus: "present",
    summaryStatus: "done",
    summary: "人工摘要",
    title: path.split("/").at(-1)?.replace(/\.md$/u, "") ?? path,
    titleSource: "index-manual",
    importance: null,
    contentRole: null,
    sourceType: null,
    contentDate: null,
    activityAt: now,
    activitySource: "observed",
    firstSeenAt: now,
    lastSeenAt: now,
    ...overrides
  };
}

export function runtimeState(records: NoteRecord[], generatedAt = "2026-08-01T00:00:00.000Z"): RuntimeState {
  return {
    schemaVersion: 2,
    topologyVersion: 2,
    generatedAt,
    notes: Object.fromEntries(records.map((record) => [record.path, record]))
  };
}

export function emptyValidation(overrides: Partial<ValidationResult> = {}): ValidationResult {
  return {
    sourceNotes: 0,
    indexes: 0,
    coverageMissing: [],
    duplicateCoverage: [],
    misplacedCoverage: [],
    liftLimitViolations: [],
    childCoverageMissing: [],
    duplicateChildCoverage: [],
    misplacedChildCoverage: [],
    brokenNoteLinks: [],
    brokenChildLinks: [],
    sectionErrors: [],
    numberingErrors: [],
    rootNavigationErrors: [],
    ...overrides
  };
}

export function syncPlan(overrides: Partial<SyncPlan> = {}): SyncPlan {
  const topology = buildIndexTopology(new Set(), DEFAULT_SETTINGS);
  return {
    mode: "full",
    generatedAt: "2026-08-01T00:00:00.000Z",
    topology,
    nextState: runtimeState([]),
    writes: [],
    deletions: [],
    blockedDeletions: [],
    blockedChanges: [],
    tasks: [],
    movedFiles: new Map(),
    newFiles: [],
    changedFiles: [],
    missingFiles: [],
    validation: emptyValidation(),
    ...overrides
  };
}

export function canonicalIndex(noteLines = "", childLines = ""): string {
  return `# 测试内容索引

## 内容说明

人工说明

## 目录概览

概览

## 重要内容

## 最近新增或更新

## 子目录

${childLines}

## 全部笔记

${noteLines}
`;
}
