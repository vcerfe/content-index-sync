export const INDEX_FILENAME = "内容索引.md";
export const LEGACY_BLOCK_PREFIX = "CONTENT-INDEX";

export const TODO_MARKER = "INDEX_TODO";
export const REVIEW_MARKER = "INDEX_REVIEW";
export const MISSING_MARKER = "INDEX_MISSING";
export const MOVED_MARKER = "INDEX_MOVED?";
export const PRIVATE_MARKER = "INDEX_PRIVATE";
export const DEFAULT_MARKER_COLOR = "#ff0000";

export const KNOWN_MARKERS = [
  TODO_MARKER,
  REVIEW_MARKER,
  MISSING_MARKER,
  MOVED_MARKER,
  PRIVATE_MARKER
] as const;

export const INDEX_SECTION_KEYS = [
  "description",
  "overview",
  "important",
  "recent",
  "children",
  "notes"
] as const;

export const INDEX_SECTION_LABELS = {
  description: "内容说明",
  overview: "目录概览",
  important: "重要内容",
  recent: "最近新增或更新",
  children: "子目录",
  notes: "全部笔记"
} as const;

export const TECHNICAL_DIRECTORY_NAMES = new Set([
  ".git",
  ".obsidian",
  ".trash",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".cache",
  "dist",
  "build",
  "target"
]);

export const NON_CONTENT_ROOTS = new Set([
  "Private",
  "Assets",
  "Images",
  "Templates",
  "tests"
]);
