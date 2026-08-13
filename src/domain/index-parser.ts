import { BLOCK_PREFIX, INDEX_FILENAME, KNOWN_MARKERS, MANAGED_BLOCKS, TODO_MARKER } from "./constants";
import type { ChildEntry, IndexEntry, ParsedIndex, SummaryStatus } from "./model";
import {
  directoryForIndexPath,
  normalizeVaultPath,
  parentPath
} from "./path-utils";

const NOTE_ENTRY = /^(?<number>\d+)\.\s+\[(?<title>.*?)\]\((?<link><[^>]*>|(?:\\\)|[^)])*)\)\s*[：:]\s*(?<summary>.*)$/u;
const CHILD_ENTRY = /^[-*+]\s+\[(?<title>.*?)\]\((?<link><[^>]*>|(?:\\\)|[^)])*)\)(?<meta>\s*[（(][^：:\n]*[）)])?\s*[：:]\s*(?<summary>.*?)(?:\s*<!--\s*CONTENT-INDEX:DIR\s+(?<directory>.*?)\s*-->)?$/u;

function beginMarker(name: string): string {
  return `<!-- ${BLOCK_PREFIX}:BEGIN ${name} -->`;
}

function endMarker(name: string): string {
  return `<!-- ${BLOCK_PREFIX}:END ${name} -->`;
}

function legacyBeginMarker(name: string): string {
  return `<!-- INDEX:BEGIN ${name} -->`;
}

function legacyEndMarker(name: string): string {
  return `<!-- INDEX:END ${name} -->`;
}

export function extractManagedBlock(text: string, name: string, legacy = false): string | null {
  const begin = legacy ? legacyBeginMarker(name) : beginMarker(name);
  const end = legacy ? legacyEndMarker(name) : endMarker(name);
  const start = text.indexOf(begin);
  if (start === -1) return null;
  const bodyStart = start + begin.length;
  const finish = text.indexOf(end, bodyStart);
  if (finish === -1) return null;
  return text.slice(bodyStart, finish).replace(/^\r?\n/u, "").replace(/\r?\n$/u, "");
}

function unwrapLink(link: string): string {
  const unwrapped = link.startsWith("<") && link.endsWith(">") ? link.slice(1, -1) : link;
  return decodeURIComponent(unwrapped.replaceAll("\\)", ")"));
}

export function resolveIndexLink(indexPath: string, link: string): string | null {
  const value = unwrapLink(link).split("#", 1)[0] ?? "";
  if (!value || /^(?:https?|mailto|obsidian):/iu.test(value)) return null;
  const baseParts = directoryForIndexPath(indexPath).split("/").filter(Boolean);
  const parts = [...baseParts];
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return normalizeVaultPath(parts.join("/"));
}

function parseNoteEntries(indexPath: string, block: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const [offset, line] of block.split(/\r?\n/u).entries()) {
    const match = line.trim().match(NOTE_ENTRY);
    if (!match?.groups) continue;
    const { link = "", title = "", summary = "", number = "" } = match.groups;
    const targetPath = resolveIndexLink(indexPath, link);
    if (!targetPath?.toLowerCase().endsWith(".md")) continue;
    entries.push({
      indexPath,
      targetPath,
      title: title.replaceAll("\\[", "[").replaceAll("\\]", "]"),
      summary: summary.trim(),
      lineNumber: offset + 1,
      displayedNumber: Number(number)
    });
  }
  return entries;
}

function parseChildEntries(indexPath: string, block: string): ChildEntry[] {
  const entries: ChildEntry[] = [];
  for (const [offset, line] of block.split(/\r?\n/u).entries()) {
    const match = line.trim().match(CHILD_ENTRY);
    if (!match?.groups) continue;
    const { link = "", title = "", summary = "" } = match.groups;
    const resolved = resolveIndexLink(indexPath, link);
    const targetIndexPath = resolved?.endsWith(`/${INDEX_FILENAME}`) || resolved === INDEX_FILENAME ? resolved : null;
    const encodedDirectory = match.groups.directory?.trim();
    const directoryPath = encodedDirectory
      ? normalizeVaultPath(decodeURIComponent(encodedDirectory))
      : targetIndexPath
        ? directoryForIndexPath(targetIndexPath)
        : resolved
          ? parentPath(resolved)
          : "";
    entries.push({
      indexPath,
      directoryPath,
      targetIndexPath,
      title,
      summary: summary.trim(),
      linkMeta: match.groups.meta?.trim() ?? "",
      lineNumber: offset + 1
    });
  }
  return entries;
}

function stripManagedAndDefaultStructure(text: string): string[] {
  let remaining = text;
  for (const name of MANAGED_BLOCKS) {
    for (const legacy of [false, true]) {
      const begin = legacy ? legacyBeginMarker(name) : beginMarker(name);
      const end = legacy ? legacyEndMarker(name) : endMarker(name);
      const start = remaining.indexOf(begin);
      if (start === -1) continue;
      const finish = remaining.indexOf(end, start + begin.length);
      if (finish === -1) continue;
      remaining = `${remaining.slice(0, start)}${remaining.slice(finish + end.length)}`;
    }
  }
  const defaultHeadings = new Set([
    "## 内容说明",
    "## 目录概览",
    "## 重要内容",
    "## 最近新增或更新",
    "## 子目录",
    "## 子文件夹",
    "## 笔记",
    "## 全部笔记"
  ]);
  return remaining.split(/\r?\n/u).map((line) => line.trim()).filter((line) => {
    if (!line || line.startsWith("# ") || defaultHeadings.has(line) || line === TODO_MARKER) return false;
    return true;
  });
}

export function parseIndex(path: string, text: string): ParsedIndex {
  const v2Notes = extractManagedBlock(text, "notes");
  const v1Notes = extractManagedBlock(text, "notes", true);
  const v2Children = extractManagedBlock(text, "children");
  const v1Children = extractManagedBlock(text, "children", true);
  const format: ParsedIndex["format"] = v2Notes !== null ? "v2" : v1Notes !== null ? "v1" : "unmanaged";
  const missingBlocks = format === "v2"
    ? MANAGED_BLOCKS.filter((name) => extractManagedBlock(text, name) === null)
    : [];
  return {
    path,
    text,
    format,
    description: extractManagedBlock(text, "description")?.trim() || TODO_MARKER,
    noteEntries: parseNoteEntries(path, v2Notes ?? v1Notes ?? text),
    childEntries: parseChildEntries(path, v2Children ?? v1Children ?? ""),
    unmanagedContent: stripManagedAndDefaultStructure(text),
    missingBlocks: [...missingBlocks]
  };
}

export function summaryStatus(summary: string): SummaryStatus {
  const normalized = summary.trim();
  if (!normalized || normalized === TODO_MARKER) return "todo";
  const marker = KNOWN_MARKERS.find((candidate) => normalized === candidate || normalized.startsWith(`${candidate}：`) || normalized.startsWith(`${candidate}:`));
  if (!marker) return "done";
  if (marker === "INDEX_REVIEW") return "review";
  if (marker === "INDEX_MISSING") return "missing";
  if (marker === "INDEX_MOVED?") return "moved";
  if (marker === "INDEX_PRIVATE") return "private";
  return "todo";
}

export function addSummaryMarker(marker: string, summary: string): string {
  let value = summary.trim();
  for (const known of KNOWN_MARKERS) {
    if (value === known) value = "";
    else if (value.startsWith(`${known}：`) || value.startsWith(`${known}:`)) value = value.slice(known.length + 1).trim();
  }
  return value ? `${marker}：${value}` : marker;
}

export function removeSummaryMarker(marker: string, summary: string): string {
  const value = summary.trim();
  if (value === marker) return "";
  for (const separator of ["：", ":"]) {
    if (value.startsWith(`${marker}${separator}`)) return value.slice(marker.length + 1).trim();
  }
  return value;
}
