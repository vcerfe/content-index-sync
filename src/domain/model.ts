export type SummaryStatus = "done" | "todo" | "review" | "missing" | "moved" | "private";
export type FileStatus = "present" | "missing";
export type TitleSource = "frontmatter" | "heading" | "filename" | "index-manual";
export type SyncMode = "incremental" | "full" | "migration";
export type ActivitySource = "observed" | "content_date" | "unknown";
export type IndexSectionKey = "description" | "overview" | "important" | "recent" | "children" | "notes";

export interface ContentIndexSettings {
  schemaVersion: 2;
  automaticIncrementalSync: boolean;
  modifyDebounceMs: number;
  structureDebounceMs: number;
  deepMaintenanceEnabled: boolean;
  deepMaintenanceIntervalDays: number;
  noteCapacity: number;
  visibleItemCapacity: number;
  maxNoteLift: number;
  recentCount: number;
  markerColor: string;
  excludedFolders: string[];
  alwaysIndexFolders: string[];
  chronologicalFolders: string[];
  fileOpenMode: "replace" | "tab" | "split";
  migrationCompleted: boolean;
  lastDeepMaintenanceAt: string | null;
  lastSuccessfulSyncAt: string | null;
  lastMaintenanceTaskKey: string | null;
}

export interface ParsedMetadata {
  automaticTitle: string;
  automaticTitleSource: Exclude<TitleSource, "index-manual">;
  importance: string | null;
  contentRole: string | null;
  sourceType: string | null;
  contentDate: string | null;
}

export interface ScannedNote extends ParsedMetadata {
  path: string;
  rawHash: string;
  semanticHash: string;
  indexFieldsHash: string;
  size: number;
  mtime: number;
}

export interface NoteRecord {
  path: string;
  rawHash: string;
  semanticHash: string;
  indexFieldsHash: string;
  size: number;
  mtime: number;
  ownerIndex: string;
  fileStatus: FileStatus;
  summaryStatus: SummaryStatus;
  summary: string;
  title: string;
  titleSource: TitleSource;
  importance: string | null;
  contentRole: string | null;
  sourceType: string | null;
  contentDate: string | null;
  activityAt: string | null;
  activitySource: ActivitySource;
  firstSeenAt: string;
  lastSeenAt: string;
  previousPath?: string;
}

export interface IndexEntry {
  indexPath: string;
  targetPath: string;
  title: string;
  summary: string;
  lineNumber: number;
  displayedNumber: number | null;
}

export interface ChildEntry {
  indexPath: string;
  directoryPath: string;
  targetIndexPath: string | null;
  title: string;
  summary: string;
  linkMeta: string;
  lineNumber: number;
}

export interface ParsedIndexSection {
  key: IndexSectionKey;
  headingLine: string;
  headingLabel: string;
  body: string;
  headingOffset: number;
  bodyOffset: number;
  endOffset: number;
  lineNumber: number;
}

export interface ParsedIndex {
  path: string;
  text: string;
  format: "v1" | "v2_marked" | "v2" | "unmanaged";
  description: string;
  noteEntries: IndexEntry[];
  childEntries: ChildEntry[];
  sections: Partial<Record<IndexSectionKey, ParsedIndexSection>>;
  unmanagedContent: string[];
  sectionErrors: string[];
}

export interface IndexNode {
  directoryPath: string;
  indexPath: string;
  ownedNotes: string[];
  directContentDirectories: string[];
  childIndexes: string[];
  descendantNoteCount: number;
  visibleItemCount: number;
  maxManagedLift: number;
  selectionReasons: string[];
  overlongReason: "leaf_capacity" | "directory_count" | null;
}

export interface IndexTopology {
  selectedDirectories: Set<string>;
  ownerByNote: Map<string, string>;
  nodes: Map<string, IndexNode>;
  overlongIndexes: string[];
}

export interface RuntimeState {
  schemaVersion: 2;
  topologyVersion: 1 | 2;
  generatedAt: string;
  notes: Record<string, NoteRecord>;
}

export interface IndexWrite {
  path: string;
  beforeText: string | null;
  afterText: string;
}

export interface BlockedDeletion {
  path: string;
  reasons: string[];
}

export interface BlockedIndexChange {
  path: string;
  reasons: string[];
}

export interface SyncTask {
  key: string;
  status: SummaryStatus | "overlong" | "blocked_delete" | "blocked_change";
  title: string;
  sourceNote?: string;
  ownerIndex?: string;
  indexPath?: string;
  reason: string;
  actionHint: string;
  changedAt: string;
}

export interface SyncPlan {
  mode: SyncMode;
  generatedAt: string;
  topology: IndexTopology;
  nextState: RuntimeState;
  writes: IndexWrite[];
  deletions: string[];
  blockedDeletions: BlockedDeletion[];
  blockedChanges: BlockedIndexChange[];
  tasks: SyncTask[];
  movedFiles: Map<string, string>;
  newFiles: string[];
  changedFiles: string[];
  missingFiles: string[];
  validation: ValidationResult;
}

export interface ValidationResult {
  sourceNotes: number;
  indexes: number;
  coverageMissing: string[];
  duplicateCoverage: string[];
  misplacedCoverage: string[];
  liftLimitViolations: string[];
  childCoverageMissing: string[];
  duplicateChildCoverage: string[];
  misplacedChildCoverage: string[];
  brokenNoteLinks: string[];
  brokenChildLinks: string[];
  sectionErrors: string[];
  numberingErrors: string[];
  rootNavigationErrors: string[];
}

export interface TransactionOperation {
  path: string;
  kind: "create" | "update" | "delete";
  beforeText: string | null;
  afterText: string | null;
  beforeHash: string | null;
  afterHash: string | null;
}

export interface TransactionRecord {
  id: string;
  status: "prepared" | "writing" | "written" | "committed" | "rolling_back" | "rolled_back" | "failed" | "superseded";
  createdAt: string;
  operations: TransactionOperation[];
  error?: string;
  resolution?: string;
}
