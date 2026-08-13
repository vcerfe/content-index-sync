import { BLOCK_PREFIX, MANAGED_BLOCKS, TODO_MARKER } from "./constants";
import type { ChildEntry, ContentIndexSettings, IndexNode, NoteRecord, ParsedIndex } from "./model";
import { extractManagedBlock } from "./index-parser";
import {
  basename,
  indexPathForDirectory,
  isWithin,
  markdownAnchor,
  parentPath,
  relativePath
} from "./path-utils";

export interface RenderContext {
  node: IndexNode;
  records: ReadonlyMap<string, NoteRecord>;
  allNodes: ReadonlyMap<string, IndexNode>;
  settings: ContentIndexSettings;
  existing: ParsedIndex | null;
  existingChildEntries: ReadonlyMap<string, ChildEntry>;
}

function managedBlock(name: string, body: string): string {
  const trimmed = body.trimEnd();
  const content = trimmed ? `\n${trimmed}\n` : "\n";
  return `<!-- ${BLOCK_PREFIX}:BEGIN ${name} -->${content}<!-- ${BLOCK_PREFIX}:END ${name} -->`;
}

function escapeTitle(title: string): string {
  return title.replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function formatLink(link: string): string {
  return /[ ()#]/u.test(link) ? `<${link}>` : link;
}

function importanceRank(value: string | null): number {
  return ({ S: 0, A: 1, B: 2, C: 3, D: 4 } as Record<string, number>)[value ?? ""] ?? 5;
}

function compareRecords(left: NoteRecord, right: NoteRecord, chronological: boolean): number {
  if (!chronological) {
    const importance = importanceRank(left.importance) - importanceRank(right.importance);
    if (importance !== 0) return importance;
  }
  const date = (right.contentDate ?? "").localeCompare(left.contentDate ?? "");
  if (date !== 0) return date;
  return left.title.localeCompare(right.title, "zh-CN", { numeric: true }) || left.path.localeCompare(right.path);
}

function isChronological(directoryPath: string, settings: ContentIndexSettings): boolean {
  return settings.chronologicalFolders.some((folder) => isWithin(directoryPath, folder) || isWithin(folder, directoryPath));
}

function titleForDirectory(directoryPath: string): string {
  return basename(directoryPath) || "仓库";
}

function descendantRecords(context: RenderContext): NoteRecord[] {
  return [...context.records.values()].filter((record) => {
    return record.fileStatus === "present" && isWithin(record.path, context.node.directoryPath);
  });
}

function renderOverview(context: RenderContext): string {
  const { node } = context;
  const childIndexCount = node.childIndexes.length;
  return `本目录及后代共有 ${node.descendantNoteCount} 篇笔记；本页详细收录 ${node.ownedNotes.length} 篇，并连接 ${childIndexCount} 个下级内容索引。`;
}

function renderImportant(context: RenderContext): string {
  const records = context.node.ownedNotes
    .map((path) => context.records.get(path))
    .filter((record): record is NoteRecord => Boolean(record) && record?.fileStatus === "present" && ["S", "A"].includes(record.importance ?? ""))
    .sort((left, right) => compareRecords(left, right, false));
  return records.map((record) => {
    const link = formatLink(relativePath(context.node.directoryPath, record.path));
    return `- [${escapeTitle(record.title)}](${link})`;
  }).join("\n");
}

function renderRecent(context: RenderContext): string {
  return descendantRecords(context)
    .filter((record) => record.activityAt !== null && record.activitySource !== "unknown")
    .sort((left, right) => (right.activityAt ?? "").localeCompare(left.activityAt ?? "") || left.path.localeCompare(right.path))
    .slice(0, context.settings.recentCount)
    .map((record) => {
      const link = formatLink(relativePath(context.node.directoryPath, record.path));
      return `- [${escapeTitle(record.title)}](${link})`;
    }).join("\n");
}

function renderChildren(context: RenderContext): string {
  const lines: string[] = [];
  for (const directoryPath of context.node.directContentDirectories) {
    const childIndexPath = indexPathForDirectory(directoryPath);
    const childNode = context.allNodes.get(childIndexPath);
    const existing = context.existingChildEntries.get(directoryPath);
    const title = existing?.title || titleForDirectory(directoryPath);
    const summary = existing?.summary || TODO_MARKER;
    const count = childNode?.descendantNoteCount
      ?? descendantRecords(context).filter((record) => isWithin(record.path, directoryPath)).length;
    const link = childNode
      ? formatLink(relativePath(context.node.directoryPath, childIndexPath))
      : `#${markdownAnchor(titleForDirectory(directoryPath))}`;
    lines.push(`- [${escapeTitle(title)}](${link})（${count} 篇）：${summary} <!-- ${BLOCK_PREFIX}:DIR ${encodeURIComponent(directoryPath)} -->`);
  }
  return lines.join("\n");
}

function renderRecordLine(number: number, context: RenderContext, record: NoteRecord): string {
  const link = formatLink(relativePath(context.node.directoryPath, record.path));
  return `${number}. [${escapeTitle(record.title)}](${link})：${record.summary}`;
}

function renderNotes(context: RenderContext): string {
  const records = context.node.ownedNotes
    .map((path) => context.records.get(path))
    .filter((record): record is NoteRecord => Boolean(record));
  const chronological = isChronological(context.node.directoryPath, context.settings);
  const direct: NoteRecord[] = [];
  const branchGroups = new Map<string, Map<string, NoteRecord[]>>();
  for (const record of records) {
    const noteDirectory = parentPath(record.path);
    const relativeDirectory = relativePath(context.node.directoryPath, noteDirectory);
    if (relativeDirectory === ".") {
      direct.push(record);
      continue;
    }
    const parts = relativeDirectory.split("/");
    const branch = parts[0] ?? relativeDirectory;
    const subgroup = parts.slice(1).join("/");
    const branchMap = branchGroups.get(branch) ?? new Map<string, NoteRecord[]>();
    const group = branchMap.get(subgroup) ?? [];
    group.push(record);
    branchMap.set(subgroup, group);
    branchGroups.set(branch, branchMap);
  }
  const lines: string[] = [];
  let number = 1;
  const appendRecords = (items: NoteRecord[]): void => {
    for (const record of items.sort((left, right) => compareRecords(left, right, chronological))) {
      lines.push(renderRecordLine(number, context, record));
      number += 1;
    }
  };
  if (direct.length > 0) {
    if (branchGroups.size > 0) lines.push("### 本目录", "");
    appendRecords(direct);
  }
  for (const [branch, subgroups] of [...branchGroups].sort(([left], [right]) => left.localeCompare(right, "zh-CN", { numeric: true }))) {
    if (lines.length > 0) lines.push("");
    lines.push(`### ${branch}`, "");
    const branchDirect = subgroups.get("") ?? [];
    if (branchDirect.length > 0) appendRecords(branchDirect);
    for (const [subgroup, items] of [...subgroups].filter(([key]) => key).sort(([left], [right]) => left.localeCompare(right, "zh-CN", { numeric: true }))) {
      if (lines.at(-1) !== "") lines.push("");
      lines.push(`#### ${branch} / ${subgroup}`, "");
      appendRecords(items);
    }
  }
  return lines.join("\n");
}

function canonicalIndex(context: RenderContext): string {
  const title = context.node.directoryPath ? `${titleForDirectory(context.node.directoryPath)} 内容索引` : "仓库内容索引";
  const description = context.existing?.description || TODO_MARKER;
  return [
    `# ${title}`,
    "",
    "## 内容说明",
    "",
    managedBlock("description", description),
    "",
    "## 目录概览",
    "",
    managedBlock("overview", renderOverview(context)),
    "",
    "## 重要内容",
    "",
    managedBlock("important", renderImportant(context)),
    "",
    "## 最近新增或更新",
    "",
    managedBlock("recent", renderRecent(context)),
    "",
    "## 子目录",
    "",
    managedBlock("children", renderChildren(context)),
    "",
    "## 全部笔记",
    "",
    managedBlock("notes", renderNotes(context)),
    ""
  ].join("\n");
}

function replaceManagedBlock(text: string, name: string, body: string): string {
  const begin = `<!-- ${BLOCK_PREFIX}:BEGIN ${name} -->`;
  const end = `<!-- ${BLOCK_PREFIX}:END ${name} -->`;
  const start = text.indexOf(begin);
  const finish = text.indexOf(end, start + begin.length);
  if (start === -1 || finish === -1) return text;
  return `${text.slice(0, start)}${managedBlock(name, body)}${text.slice(finish + end.length)}`;
}

export function renderIndex(context: RenderContext): string {
  if (context.existing?.format !== "v2" || context.existing.missingBlocks.length > 0) return canonicalIndex(context);
  const bodies = new Map<string, string>([
    ["description", extractManagedBlock(context.existing.text, "description")?.trim() || TODO_MARKER],
    ["overview", renderOverview(context)],
    ["important", renderImportant(context)],
    ["recent", renderRecent(context)],
    ["children", renderChildren(context)],
    ["notes", renderNotes(context)]
  ]);
  let text = context.existing.text;
  for (const name of MANAGED_BLOCKS) text = replaceManagedBlock(text, name, bodies.get(name) ?? "");
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function childEntryMap(parsedIndexes: Iterable<ParsedIndex>): Map<string, ChildEntry> {
  const result = new Map<string, ChildEntry>();
  for (const parsed of parsedIndexes) {
    for (const entry of parsed.childEntries) {
      if (!result.has(entry.directoryPath)) result.set(entry.directoryPath, entry);
    }
  }
  return result;
}

export function indexRecordMap(records: Iterable<NoteRecord>): Map<string, NoteRecord> {
  return new Map([...records].map((record) => [record.path, record]));
}
