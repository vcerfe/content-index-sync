import { INDEX_FILENAME, MISSING_MARKER, REVIEW_MARKER, TODO_MARKER } from "./constants";
import type {
  BlockedDeletion,
  BlockedIndexChange,
  ContentIndexSettings,
  ActivitySource,
  NoteRecord,
  ParsedIndex,
  RuntimeState,
  ScannedNote,
  SummaryStatus,
  SyncMode,
  SyncPlan,
  SyncTask,
  TitleSource
} from "./model";
import { addSummaryMarker, parseIndex, removeSummaryMarker, summaryStatus } from "./index-parser";
import { childEntryMap, indexRecordMap, renderIndex } from "./index-renderer";
import { buildIndexTopology } from "./topology";
import { indexPathForDirectory, parentPath } from "./path-utils";
import { validateIndexDocuments } from "./validator";

export interface BuildPlanInput {
  mode: SyncMode;
  now: string;
  scannedNotes: ScannedNote[];
  existingIndexes: Map<string, string>;
  previousState: RuntimeState | null;
  settings: ContentIndexSettings;
  renameHints?: Map<string, string>;
  confirmedDeletedPaths?: ReadonlySet<string>;
  externalIndexReferences?: ReadonlyMap<string, string[]>;
}

function entryMap(parsedIndexes: Iterable<ParsedIndex>): Map<string, ReturnType<typeof parseIndex>["noteEntries"][number]> {
  const result = new Map<string, ReturnType<typeof parseIndex>["noteEntries"][number]>();
  for (const parsed of parsedIndexes) {
    for (const entry of parsed.noteEntries) if (!result.has(entry.targetPath)) result.set(entry.targetPath, entry);
  }
  return result;
}

function uniqueHashMoves(
  oldRecords: ReadonlyMap<string, NoteRecord>,
  current: ReadonlyMap<string, ScannedNote>,
  missing: ReadonlySet<string>,
  newPaths: ReadonlySet<string>
): Map<string, string> {
  const oldByHash = new Map<string, string[]>();
  const currentByHash = new Map<string, string[]>();
  for (const path of missing) {
    const hash = oldRecords.get(path)?.rawHash;
    if (!hash) continue;
    const values = oldByHash.get(hash) ?? [];
    values.push(path);
    oldByHash.set(hash, values);
  }
  for (const path of newPaths) {
    const hash = current.get(path)?.rawHash;
    if (!hash) continue;
    const values = currentByHash.get(hash) ?? [];
    values.push(path);
    currentByHash.set(hash, values);
  }
  const moves = new Map<string, string>();
  for (const [hash, oldPaths] of oldByHash) {
    const destinations = currentByHash.get(hash) ?? [];
    if (oldPaths.length === 1 && destinations.length === 1) moves.set(oldPaths[0]!, destinations[0]!);
  }
  return moves;
}

function ownerForMissing(path: string, selectedDirectories: ReadonlySet<string>): string {
  let directory = parentPath(path);
  while (!selectedDirectories.has(directory)) directory = parentPath(directory);
  return indexPathForDirectory(directory);
}

function titleChoice(
  mode: SyncMode,
  scanned: ScannedNote,
  old: NoteRecord | undefined,
  existingTitle: string | undefined
): { title: string; source: TitleSource } {
  if (mode === "migration" && existingTitle) return { title: existingTitle, source: "index-manual" };
  if (old?.titleSource === "index-manual") return { title: existingTitle || old.title, source: "index-manual" };
  if (old && existingTitle && existingTitle !== old.title) return { title: existingTitle, source: "index-manual" };
  if (!old && existingTitle) return { title: existingTitle, source: "index-manual" };
  return { title: scanned.automaticTitle, source: scanned.automaticTitleSource };
}

function buildCurrentRecord(
  input: BuildPlanInput,
  scanned: ScannedNote,
  old: NoteRecord | undefined,
  previousPath: string | undefined,
  existingEntry: { title: string; summary: string } | undefined,
  ownerIndex: string
): { record: NoteRecord; changed: boolean; isNew: boolean } {
  const isNew = !old && !existingEntry;
  const legacyMigrationBaseline = input.mode === "migration" && Boolean(old) && !old?.indexFieldsHash;
  const semanticChanged = Boolean(old && !legacyMigrationBaseline && old.semanticHash !== scanned.semanticHash);
  const indexFieldsChanged = Boolean(old && !legacyMigrationBaseline && old.indexFieldsHash !== scanned.indexFieldsHash);
  const meaningfulChanged = semanticChanged || indexFieldsChanged;
  const selectedSummary = existingEntry?.summary || old?.summary || TODO_MARKER;
  let status: SummaryStatus = summaryStatus(selectedSummary);
  let summary = selectedSummary;
  if (isNew) {
    status = "todo";
    summary = TODO_MARKER;
  } else if (status === "missing") {
    summary = removeSummaryMarker(MISSING_MARKER, summary) || TODO_MARKER;
    status = summaryStatus(summary);
  }
  if (semanticChanged && status === "done") {
    status = "review";
    summary = addSummaryMarker(REVIEW_MARKER, summary);
  }
  const title = titleChoice(input.mode, scanned, old, existingEntry?.title);
  const firstSeenAt = old?.firstSeenAt || input.now;
  let activityAt: string | null;
  let activitySource: ActivitySource;
  if (isNew || meaningfulChanged) {
    activityAt = input.now;
    activitySource = "observed";
  } else if (legacyMigrationBaseline) {
    activityAt = scanned.contentDate ? `${scanned.contentDate}T00:00:00.000Z` : null;
    activitySource = scanned.contentDate ? "content_date" : "unknown";
  } else if (old?.activitySource) {
    activityAt = old.activityAt;
    activitySource = old.activitySource;
  } else if (old && old.firstSeenAt === input.previousState?.generatedAt) {
    activityAt = old.activityAt;
    activitySource = "observed";
  } else {
    activityAt = scanned.contentDate ? `${scanned.contentDate}T00:00:00.000Z` : null;
    activitySource = scanned.contentDate ? "content_date" : "unknown";
  }
  return {
    record: {
      path: scanned.path,
      rawHash: scanned.rawHash,
      semanticHash: scanned.semanticHash,
      indexFieldsHash: scanned.indexFieldsHash,
      size: scanned.size,
      mtime: scanned.mtime,
      ownerIndex,
      fileStatus: "present",
      summaryStatus: status,
      summary,
      title: title.title,
      titleSource: title.source,
      importance: scanned.importance,
      contentRole: scanned.contentRole,
      sourceType: scanned.sourceType,
      contentDate: scanned.contentDate,
      activityAt,
      activitySource,
      firstSeenAt,
      lastSeenAt: input.now,
      ...(previousPath ? { previousPath } : {})
    },
    changed: meaningfulChanged,
    isNew
  };
}

function taskForRecord(record: NoteRecord): SyncTask | null {
  if (record.summaryStatus === "done") return null;
  const reason: Record<SummaryStatus, string> = {
    done: "",
    todo: "new_or_unindexed_note",
    review: "source_changed",
    missing: "source_missing",
    moved: "possible_move",
    private: "private_placeholder"
  };
  const hint: Record<SummaryStatus, string> = {
    done: "",
    todo: "阅读全文后，在所有者索引中把 INDEX_TODO 替换为准确摘要。",
    review: "复核旧摘要；准确则删除 INDEX_REVIEW 前缀，不准确则重写。",
    missing: "确认文件是移动、误删还是确实删除；确认后再清理。",
    moved: "确认移动或重命名候选。",
    private: "仅在获得私密内容维护授权时处理。"
  };
  return {
    key: `${record.summaryStatus}\u001f${record.ownerIndex}\u001f${record.path}`,
    status: record.summaryStatus,
    title: record.title,
    sourceNote: record.path,
    ownerIndex: record.ownerIndex,
    reason: reason[record.summaryStatus],
    actionHint: hint[record.summaryStatus],
    changedAt: record.activityAt ?? record.lastSeenAt
  };
}

export function buildSyncPlan(input: BuildPlanInput): SyncPlan {
  const parsedIndexes = new Map([...input.existingIndexes].map(([path, text]) => [path, parseIndex(path, text)]));
  const existingEntries = entryMap(parsedIndexes.values());
  const existingChildren = childEntryMap(parsedIndexes.values());
  const current = new Map(input.scannedNotes.map((note) => [note.path, note]));
  const oldRecords = new Map(Object.entries(input.previousState?.notes ?? {}));
  const currentPaths = new Set(current.keys());
  const oldPresentPaths = new Set([...oldRecords].filter(([, record]) => record.fileStatus === "present").map(([path]) => path));
  const missingCandidates = new Set([...oldPresentPaths].filter((path) => !currentPaths.has(path)));
  const newCandidates = new Set([...currentPaths].filter((path) => !oldPresentPaths.has(path)));
  const movedFiles = uniqueHashMoves(oldRecords, current, missingCandidates, newCandidates);
  for (const [oldPath, newPath] of input.renameHints ?? []) {
    if (missingCandidates.has(oldPath) && newCandidates.has(newPath)) movedFiles.set(oldPath, newPath);
  }
  for (const [oldPath, newPath] of movedFiles) {
    missingCandidates.delete(oldPath);
    newCandidates.delete(newPath);
  }
  const oldPathByNew = new Map([...movedFiles].map(([oldPath, newPath]) => [newPath, oldPath]));
  const topology = buildIndexTopology(new Set(currentPaths), input.settings);
  const records = new Map<string, NoteRecord>();
  const newFiles: string[] = [];
  const changedFiles: string[] = [];

  for (const scanned of input.scannedNotes) {
    const previousPath = oldPathByNew.get(scanned.path);
    const old = oldRecords.get(previousPath ?? scanned.path);
    const existingEntry = existingEntries.get(scanned.path) ?? (previousPath ? existingEntries.get(previousPath) : undefined);
    const result = buildCurrentRecord(
      input,
      scanned,
      old,
      previousPath,
      existingEntry,
      topology.ownerByNote.get(scanned.path) ?? INDEX_FILENAME
    );
    records.set(scanned.path, result.record);
    if (result.isNew) newFiles.push(scanned.path);
    if (result.changed) changedFiles.push(scanned.path);
  }

  const confirmedDeleted = input.confirmedDeletedPaths ?? new Set<string>();
  for (const oldPath of missingCandidates) {
    if (confirmedDeleted.has(oldPath)) continue;
    const old = oldRecords.get(oldPath);
    const existingEntry = existingEntries.get(oldPath);
    if (!old && !existingEntry) continue;
    const summary = addSummaryMarker(MISSING_MARKER, existingEntry?.summary || old?.summary || TODO_MARKER);
    records.set(oldPath, {
      path: oldPath,
      rawHash: old?.rawHash ?? "",
      semanticHash: old?.semanticHash ?? "",
      indexFieldsHash: old?.indexFieldsHash ?? "",
      size: old?.size ?? 0,
      mtime: old?.mtime ?? 0,
      ownerIndex: ownerForMissing(oldPath, topology.selectedDirectories),
      fileStatus: "missing",
      summaryStatus: "missing",
      summary,
      title: existingEntry?.title || old?.title || oldPath,
      titleSource: old?.titleSource ?? "index-manual",
      importance: old?.importance ?? null,
      contentRole: old?.contentRole ?? null,
      sourceType: old?.sourceType ?? null,
      contentDate: old?.contentDate ?? null,
      activityAt: old?.activityAt ?? null,
      activitySource: old?.activitySource ?? "unknown",
      firstSeenAt: old?.firstSeenAt ?? input.now,
      lastSeenAt: input.now
    });
  }

  for (const record of records.values()) {
    if (record.fileStatus !== "missing") continue;
    const node = topology.nodes.get(record.ownerIndex);
    if (!node || node.ownedNotes.includes(record.path)) continue;
    node.ownedNotes.push(record.path);
    node.ownedNotes.sort();
    node.visibleItemCount += 1;
  }

  const recordMap = indexRecordMap(records.values());
  const targetDocuments = new Map<string, string>();
  const writes = [];
  const blockedChanges: BlockedIndexChange[] = [];
  for (const [indexPath, node] of topology.nodes) {
    const existing = parsedIndexes.get(indexPath) ?? null;
    const afterText = renderIndex({
      node,
      records: recordMap,
      allNodes: topology.nodes,
      settings: input.settings,
      existing,
      existingChildEntries: existingChildren
    });
    const beforeText = input.existingIndexes.get(indexPath) ?? null;
    targetDocuments.set(indexPath, afterText);
    if (beforeText !== afterText) {
      const canonicalRewrite = existing && (existing.format !== "v2" || existing.sectionErrors.length > 0);
      if (canonicalRewrite && existing.unmanagedContent.length > 0) {
        blockedChanges.push({
          path: indexPath,
          reasons: ["旧格式或结构损坏的索引在标准标题区域外存在用户内容，无法安全自动重建"]
        });
      } else {
        writes.push({ path: indexPath, beforeText, afterText });
      }
    }
  }

  const targetIndexes = new Set(topology.nodes.keys());
  const deletions: string[] = [];
  const blockedDeletions: BlockedDeletion[] = [];
  for (const [indexPath, parsed] of parsedIndexes) {
    if (targetIndexes.has(indexPath)) continue;
    const reasons: string[] = [];
    if (parsed.unmanagedContent.length > 0) reasons.push("标准标题区域外存在用户内容");
    const references = input.externalIndexReferences?.get(indexPath) ?? [];
    if (references.length > 0) reasons.push(`仍被 ${references.length} 篇笔记引用`);
    if (reasons.length > 0) blockedDeletions.push({ path: indexPath, reasons });
    else deletions.push(indexPath);
  }

  const validation = validateIndexDocuments({
    sourceNotePaths: currentPaths,
    records: recordMap,
    topology,
    indexDocuments: targetDocuments,
    settings: input.settings
  });
  const tasks = [...records.values()].map(taskForRecord).filter((task): task is SyncTask => Boolean(task));
  for (const indexPath of topology.overlongIndexes) {
    tasks.push({
      key: `overlong\u001f${indexPath}`,
      status: "overlong",
      title: indexPath,
      indexPath,
      reason: "leaf_or_directory_capacity",
      actionHint: "该目录无法在不移动源笔记的情况下继续拆分，可考虑人工整理目录结构。",
      changedAt: input.now
    });
  }
  for (const blocked of blockedDeletions) {
    tasks.push({
      key: `blocked_delete\u001f${blocked.path}`,
      status: "blocked_delete",
      title: blocked.path,
      indexPath: blocked.path,
      reason: blocked.reasons.join("；"),
      actionHint: "处理用户内容或外部引用后，再执行完整维护。",
      changedAt: input.now
    });
  }
  for (const blocked of blockedChanges) {
    tasks.push({
      key: `blocked_change\u001f${blocked.path}`,
      status: "blocked_change",
      title: blocked.path,
      indexPath: blocked.path,
      reason: blocked.reasons.join("；"),
      actionHint: "先把个人内容移入正式笔记或“内容说明”，再重新执行完整维护。",
      changedAt: input.now
    });
  }
  tasks.sort((left, right) => right.changedAt.localeCompare(left.changedAt) || left.key.localeCompare(right.key));

  const nextState: RuntimeState = {
    schemaVersion: 2,
    topologyVersion: 2,
    generatedAt: input.now,
    notes: Object.fromEntries([...records].sort(([left], [right]) => left.localeCompare(right)))
  };
  const unresolvedMissingFiles = [...missingCandidates].filter((path) => !confirmedDeleted.has(path)).sort();
  return {
    mode: input.mode,
    generatedAt: input.now,
    topology,
    nextState,
    writes,
    deletions: deletions.sort(),
    blockedDeletions,
    blockedChanges,
    tasks,
    movedFiles,
    newFiles: newFiles.sort(),
    changedFiles: changedFiles.sort(),
    missingFiles: unresolvedMissingFiles,
    validation
  };
}
