import { INDEX_SECTION_KEYS, INDEX_SECTION_LABELS, TODO_MARKER } from "./constants";
import type { ChildEntry, ContentIndexSettings, IndexNode, IndexSectionKey, NoteRecord, ParsedIndex } from "./model";
import { normalizeIndexHeadingLabel } from "./index-parser";
import {
  basename,
  indexPathForDirectory,
  isWithin,
  parentPath,
  relativePath
} from "./path-utils";
import { renderSummaryPresentation } from "./summary-markers";

export interface RenderContext {
  node: IndexNode;
  records: ReadonlyMap<string, NoteRecord>;
  allNodes: ReadonlyMap<string, IndexNode>;
  settings: ContentIndexSettings;
  existing: ParsedIndex | null;
  existingChildEntries: ReadonlyMap<string, ChildEntry>;
}

function escapeTitle(title: string): string {
  return title.replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function formatLink(link: string): string {
  const encoded = link.replaceAll("%", "%25").replaceAll("#", "%23");
  return /[ ()]/u.test(encoded) ? `<${encoded}>` : encoded;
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
  return `本目录及后代共有 ${node.descendantNoteCount} 篇笔记；本页详细收录 ${node.ownedNotes.length} 篇，并连接 ${node.childIndexes.length} 个下级内容索引。`;
}

function renderImportant(context: RenderContext): string {
  return context.node.ownedNotes
    .map((path) => context.records.get(path))
    .filter((record): record is NoteRecord => Boolean(record) && record?.fileStatus === "present" && ["S", "A"].includes(record.importance ?? ""))
    .sort((left, right) => compareRecords(left, right, false))
    .map((record) => {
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
  const descendants = descendantRecords(context);
  for (const directoryPath of context.node.directContentDirectories) {
    const childIndexPath = indexPathForDirectory(directoryPath);
    const childNode = context.allNodes.get(childIndexPath);
    const existing = context.existingChildEntries.get(directoryPath);
    const generatedTitle = titleForDirectory(directoryPath);
    const title = childNode ? existing?.title || generatedTitle : generatedTitle;
    const summary = existing?.summary || TODO_MARKER;
    const count = childNode?.descendantNoteCount
      ?? descendants.filter((record) => isWithin(record.path, directoryPath)).length;
    if (childNode) {
      const link = formatLink(relativePath(context.node.directoryPath, childIndexPath));
      lines.push(`- [${escapeTitle(title)}](${link})（${count} 篇）：${renderSummaryPresentation(summary, context.settings.markerColor)}`);
    } else {
      lines.push(`- **${title}**（本页收录，${count} 篇）：${renderSummaryPresentation(summary, context.settings.markerColor)}`);
    }
  }
  return lines.join("\n");
}

function renderRecordLine(number: number, context: RenderContext, record: NoteRecord): string {
  const link = formatLink(relativePath(context.node.directoryPath, record.path));
  return `${number}. [${escapeTitle(record.title)}](${link})：${renderSummaryPresentation(record.summary, context.settings.markerColor)}`;
}

function existingNestedHeading(context: RenderContext, level: 3 | 4, label: string): string {
  const body = context.existing?.sections.notes?.body;
  if (body) {
    for (const line of body.split(/\r?\n/u)) {
      const heading = line.match(/^\s{0,3}(#{3,4})[\t ]+(.+?)\s*$/u);
      if (heading?.[1]?.length !== level || heading[2] === undefined) continue;
      if (normalizeIndexHeadingLabel(heading[2]) === label) return line;
    }
  }
  return `${"#".repeat(level)} ${label}`;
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
    if (branchGroups.size > 0) lines.push(existingNestedHeading(context, 3, "本目录"), "");
    appendRecords(direct);
  }
  for (const [branch, subgroups] of [...branchGroups].sort(([left], [right]) => left.localeCompare(right, "zh-CN", { numeric: true }))) {
    if (lines.length > 0) lines.push("");
    lines.push(existingNestedHeading(context, 3, branch), "");
    const branchDirect = subgroups.get("") ?? [];
    if (branchDirect.length > 0) appendRecords(branchDirect);
    for (const [subgroup, items] of [...subgroups].filter(([key]) => key).sort(([left], [right]) => left.localeCompare(right, "zh-CN", { numeric: true }))) {
      if (lines.at(-1) !== "") lines.push("");
      const label = `${branch} / ${subgroup}`;
      lines.push(existingNestedHeading(context, 4, label), "");
      appendRecords(items);
    }
  }
  return lines.join("\n");
}

function renderedBodies(context: RenderContext): Record<IndexSectionKey, string> {
  return {
    description: renderSummaryPresentation(context.existing?.description || TODO_MARKER, context.settings.markerColor),
    overview: renderOverview(context),
    important: renderImportant(context),
    recent: renderRecent(context),
    children: renderChildren(context),
    notes: renderNotes(context)
  };
}

function canonicalIndex(context: RenderContext): string {
  const title = context.node.directoryPath ? `${titleForDirectory(context.node.directoryPath)} 内容索引` : "仓库内容索引";
  const bodies = renderedBodies(context);
  const lines = [`# ${title}`, ""];
  for (const key of INDEX_SECTION_KEYS) {
    lines.push(`## ${INDEX_SECTION_LABELS[key]}`, "");
    if (bodies[key]) lines.push(bodies[key], "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function sectionReplacement(body: string, isLast: boolean): string {
  const trimmed = body.trimEnd();
  if (!trimmed) return isLast ? "" : "\n";
  return `\n${trimmed}${isLast ? "\n" : "\n\n"}`;
}

function updateHeadingSections(context: RenderContext): string {
  const existing = context.existing;
  if (!existing) return canonicalIndex(context);
  const bodies = renderedBodies(context);
  let text = existing.text;
  const ordered = INDEX_SECTION_KEYS
    .map((key) => existing.sections[key])
    .filter((section): section is NonNullable<typeof section> => Boolean(section))
    .sort((left, right) => right.bodyOffset - left.bodyOffset);
  for (const section of ordered) {
    const isLast = section.endOffset === existing.text.length;
    text = `${text.slice(0, section.bodyOffset)}${sectionReplacement(bodies[section.key], isLast)}${text.slice(section.endOffset)}`;
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function renderIndex(context: RenderContext): string {
  if (context.existing?.format !== "v2" || context.existing.sectionErrors.length > 0) return canonicalIndex(context);
  return updateHeadingSections(context);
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
