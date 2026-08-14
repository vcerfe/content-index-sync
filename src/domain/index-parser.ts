import {
  INDEX_FILENAME,
  INDEX_SECTION_KEYS,
  INDEX_SECTION_LABELS,
  KNOWN_MARKERS,
  LEGACY_BLOCK_PREFIX,
  TODO_MARKER
} from "./constants";
import type {
  ChildEntry,
  IndexEntry,
  IndexSectionKey,
  ParsedIndex,
  ParsedIndexSection,
  SummaryStatus
} from "./model";
import {
  directoryForIndexPath,
  normalizeVaultPath,
  parentPath
} from "./path-utils";
import { normalizeSummaryPresentation } from "./summary-markers";

const NOTE_ENTRY = /^(?<number>\d+)\.\s+\[(?<title>.*?)\]\((?<link><[^>]*>|(?:\\\)|[^)])*)\)\s*[：:]\s*(?<summary>.*)$/u;
const LINKED_CHILD_ENTRY = /^[-*+]\s+\[(?<title>.*?)\]\((?<link><[^>]*>|(?:\\\)|[^)])*)\)(?<meta>\s*[（(][^：:\n]*[）)])?\s*[：:]\s*(?<summary>.*?)(?:\s*<!--\s*CONTENT-INDEX:DIR\s+(?<directory>.*?)\s*-->)?$/u;
const LOCAL_CHILD_ENTRY = /^[-*+]\s+\*\*(?<title>.*?)\*\*(?<meta>\s*[（(][^：:\n]*[）)])?\s*[：:]\s*(?<summary>.*)$/u;
const NUMBERED_HEADING_PREFIX = /^(?:\d+|[A-Z]|[IVXLCDM]+)(?:\.(?:\d+|[A-Z]|[IVXLCDM]+))*(?:\.)?(?:\s*[)—:.-])?\s+/u;

const SECTION_ALIASES = new Map<string, IndexSectionKey>([
  ...Object.entries(INDEX_SECTION_LABELS).map(([key, label]) => [label, key as IndexSectionKey] as const),
  ["子文件夹", "children"],
  ["笔记", "notes"]
]);

interface HeadingToken {
  level: number;
  rawLine: string;
  label: string;
  offset: number;
  bodyOffset: number;
  lineNumber: number;
}

function beginMarker(name: string): string {
  return `<!-- ${LEGACY_BLOCK_PREFIX}:BEGIN ${name} -->`;
}

function endMarker(name: string): string {
  return `<!-- ${LEGACY_BLOCK_PREFIX}:END ${name} -->`;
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

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function unwrapLink(link: string): string {
  const unwrapped = link.startsWith("<") && link.endsWith(">") ? link.slice(1, -1) : link;
  return safeDecode(unwrapped.replaceAll("\\)", ")"));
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

export function normalizeIndexHeadingLabel(value: string): string {
  const label = value.trim().replace(/\s+#+\s*$/u, "").replace(/\s+\^[\w-]+$/u, "").trim();
  return label.replace(NUMBERED_HEADING_PREFIX, "").trim();
}

function scanHeadings(text: string): HeadingToken[] {
  const headings: HeadingToken[] = [];
  let fence: "`" | "~" | null = null;
  let lineNumber = 0;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\n|$)/gu)) {
    const fullLine = match[0];
    if (!fullLine) break;
    lineNumber += 1;
    const rawLine = fullLine.replace(/\r?\n$/u, "");
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/u);
    if (fenceMatch?.[1]) {
      const character = fenceMatch[1][0] as "`" | "~";
      if (fence === character) fence = null;
      else if (fence === null) fence = character;
      continue;
    }
    if (fence !== null) continue;
    const heading = rawLine.match(/^\s{0,3}(#{1,6})[\t ]+(.+?)\s*$/u);
    if (!heading?.[1] || heading[2] === undefined) continue;
    const offset = match.index ?? 0;
    headings.push({
      level: heading[1].length,
      rawLine,
      label: normalizeIndexHeadingLabel(heading[2]),
      offset,
      bodyOffset: offset + fullLine.length,
      lineNumber
    });
  }
  return headings;
}

function parseHeadingSections(text: string): {
  sections: Partial<Record<IndexSectionKey, ParsedIndexSection>>;
  sectionErrors: string[];
  headings: HeadingToken[];
} {
  const headings = scanHeadings(text);
  const candidates = headings
    .map((heading, index) => ({ heading, index, key: heading.level === 2 ? SECTION_ALIASES.get(heading.label) : undefined }))
    .filter((candidate): candidate is { heading: HeadingToken; index: number; key: IndexSectionKey } => Boolean(candidate.key));
  const counts = new Map<IndexSectionKey, number>();
  const sections: Partial<Record<IndexSectionKey, ParsedIndexSection>> = {};
  for (const candidate of candidates) {
    counts.set(candidate.key, (counts.get(candidate.key) ?? 0) + 1);
    if (sections[candidate.key]) continue;
    const nextBoundary = headings.slice(candidate.index + 1).find((heading) => heading.level <= 2);
    const endOffset = nextBoundary?.offset ?? text.length;
    sections[candidate.key] = {
      key: candidate.key,
      headingLine: candidate.heading.rawLine,
      headingLabel: candidate.heading.label,
      body: text.slice(candidate.heading.bodyOffset, endOffset).trim(),
      headingOffset: candidate.heading.offset,
      bodyOffset: candidate.heading.bodyOffset,
      endOffset,
      lineNumber: candidate.heading.lineNumber
    };
  }
  const sectionErrors: string[] = [];
  for (const key of INDEX_SECTION_KEYS) {
    const count = counts.get(key) ?? 0;
    if (count === 0) sectionErrors.push(`missing:${key}`);
    if (count > 1) sectionErrors.push(`duplicate:${key}`);
  }
  const observedOrder = candidates.filter((candidate) => counts.get(candidate.key) === 1).map((candidate) => candidate.key);
  const expectedOrder = INDEX_SECTION_KEYS.filter((key) => counts.get(key) === 1);
  if (JSON.stringify(observedOrder) !== JSON.stringify(expectedOrder)) sectionErrors.push("invalid:section_order");
  return { sections, sectionErrors, headings };
}

function parseNoteEntries(indexPath: string, block: string, baseLine = 0): IndexEntry[] {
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
      summary: normalizeSummaryPresentation(summary),
      lineNumber: baseLine + offset + 1,
      displayedNumber: Number(number)
    });
  }
  return entries;
}

function inferredLocalDirectory(indexPath: string, title: string): string {
  return normalizeVaultPath([directoryForIndexPath(indexPath), title].filter(Boolean).join("/"));
}

function parseChildEntries(indexPath: string, block: string, baseLine = 0): ChildEntry[] {
  const entries: ChildEntry[] = [];
  for (const [offset, line] of block.split(/\r?\n/u).entries()) {
    const trimmed = line.trim();
    const linked = trimmed.match(LINKED_CHILD_ENTRY);
    if (linked?.groups) {
      const { link = "", title = "", summary = "" } = linked.groups;
      const resolved = resolveIndexLink(indexPath, link);
      const targetIndexPath = resolved?.endsWith(`/${INDEX_FILENAME}`) || resolved === INDEX_FILENAME ? resolved : null;
      const encodedDirectory = linked.groups.directory?.trim();
      const directoryPath = encodedDirectory
        ? normalizeVaultPath(safeDecode(encodedDirectory))
        : targetIndexPath
          ? directoryForIndexPath(targetIndexPath)
          : resolved
            ? parentPath(resolved)
            : inferredLocalDirectory(indexPath, title);
      entries.push({
        indexPath,
        directoryPath,
        targetIndexPath,
        title,
        summary: normalizeSummaryPresentation(summary),
        linkMeta: linked.groups.meta?.trim() ?? "",
        lineNumber: baseLine + offset + 1
      });
      continue;
    }
    const local = trimmed.match(LOCAL_CHILD_ENTRY);
    if (!local?.groups) continue;
    const { title = "", summary = "" } = local.groups;
    entries.push({
      indexPath,
      directoryPath: inferredLocalDirectory(indexPath, title),
      targetIndexPath: null,
      title,
      summary: normalizeSummaryPresentation(summary),
      linkMeta: local.groups.meta?.trim() ?? "",
      lineNumber: baseLine + offset + 1
    });
  }
  return entries;
}

function stripLegacyManagedStructure(text: string): string[] {
  let remaining = text;
  for (const name of INDEX_SECTION_KEYS) {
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
  return remaining.split(/\r?\n/u).map((line) => line.trim()).filter((line) => {
    if (!line || normalizeSummaryPresentation(line) === TODO_MARKER) return false;
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/u);
    if (!heading?.[1]) return true;
    if (line.startsWith("# ")) return false;
    return !SECTION_ALIASES.has(normalizeIndexHeadingLabel(heading[1]));
  });
}

function unmanagedHeadingContent(text: string, sections: Partial<Record<IndexSectionKey, ParsedIndexSection>>, headings: HeadingToken[]): string[] {
  const spans = Object.values(sections).map((section) => [section.headingOffset, section.endOffset] as const);
  const result: string[] = [];
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\n|$)/gu)) {
    const fullLine = match[0];
    if (!fullLine) break;
    const offset = match.index ?? 0;
    if (spans.some(([start, end]) => offset >= start && offset < end)) continue;
    const line = fullLine.trim();
    if (!line) continue;
    const heading = headings.find((candidate) => candidate.offset === offset);
    if (heading?.level === 1) continue;
    result.push(line);
  }
  return result;
}

export function parseIndex(path: string, text: string): ParsedIndex {
  const headingData = parseHeadingSections(text);
  const markedV2 = text.includes(`<!-- ${LEGACY_BLOCK_PREFIX}:BEGIN`);
  const markedV1 = text.includes("<!-- INDEX:BEGIN");
  const format: ParsedIndex["format"] = markedV2
    ? "v2_marked"
    : markedV1
      ? "v1"
      : Object.keys(headingData.sections).length > 0
        ? "v2"
        : "unmanaged";
  const notesSection = headingData.sections.notes;
  const childrenSection = headingData.sections.children;
  const markedNotes = extractManagedBlock(text, "notes");
  const legacyNotes = extractManagedBlock(text, "notes", true);
  const markedChildren = extractManagedBlock(text, "children");
  const legacyChildren = extractManagedBlock(text, "children", true);
  const sectionErrors = format === "v2"
    ? headingData.sectionErrors
    : format === "v2_marked"
      ? INDEX_SECTION_KEYS.filter((name) => extractManagedBlock(text, name) === null).map((name) => `missing:${name}`)
      : [];
  return {
    path,
    text,
    format,
    description: format === "v2"
      ? normalizeSummaryPresentation(headingData.sections.description?.body || TODO_MARKER)
      : normalizeSummaryPresentation(extractManagedBlock(text, "description") || TODO_MARKER),
    noteEntries: parseNoteEntries(path, markedNotes ?? legacyNotes ?? notesSection?.body ?? text, notesSection?.lineNumber ?? 0),
    childEntries: parseChildEntries(path, markedChildren ?? legacyChildren ?? childrenSection?.body ?? "", childrenSection?.lineNumber ?? 0),
    sections: headingData.sections,
    unmanagedContent: format === "v2"
      ? unmanagedHeadingContent(text, headingData.sections, headingData.headings)
      : stripLegacyManagedStructure(text),
    sectionErrors: [...sectionErrors]
  };
}

export function summaryStatus(summary: string): SummaryStatus {
  const normalized = normalizeSummaryPresentation(summary);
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
  let value = normalizeSummaryPresentation(summary);
  for (const known of KNOWN_MARKERS) {
    if (value === known) value = "";
    else if (value.startsWith(`${known}：`) || value.startsWith(`${known}:`)) value = value.slice(known.length + 1).trim();
  }
  return value ? `${marker}：${value}` : marker;
}

export function removeSummaryMarker(marker: string, summary: string): string {
  const value = normalizeSummaryPresentation(summary);
  if (value === marker) return "";
  for (const separator of ["：", ":"]) {
    if (value.startsWith(`${marker}${separator}`)) return value.slice(marker.length + 1).trim();
  }
  return value;
}
