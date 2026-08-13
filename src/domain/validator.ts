import { MANAGED_BLOCKS, MISSING_MARKER } from "./constants";
import type { ContentIndexSettings, IndexTopology, NoteRecord, ValidationResult } from "./model";
import { parseIndex } from "./index-parser";
import {
  indexPathForDirectory,
  parentPath,
  pathDepth
} from "./path-utils";

export interface ValidationInput {
  sourceNotePaths: ReadonlySet<string>;
  records: ReadonlyMap<string, NoteRecord>;
  topology: IndexTopology;
  indexDocuments: ReadonlyMap<string, string>;
  settings: ContentIndexSettings;
}

export function validationFailureCount(result: ValidationResult): number {
  return Object.entries(result)
    .filter(([key]) => !["sourceNotes", "indexes"].includes(key))
    .reduce((total, [, value]) => total + (Array.isArray(value) ? value.length : 0), 0);
}

export function validateIndexDocuments(input: ValidationInput): ValidationResult {
  const noteCoverage = new Map<string, string[]>();
  const childCoverage = new Map<string, string[]>();
  const brokenNoteLinks = new Set<string>();
  const brokenChildLinks = new Set<string>();
  const markerMissing: string[] = [];
  const numberingErrors: string[] = [];
  const rootNavigationErrors: string[] = [];

  for (const [indexPath, text] of input.indexDocuments) {
    const parsed = parseIndex(indexPath, text);
    if (parsed.format !== "v2") markerMissing.push(indexPath);
    else {
      const missing = MANAGED_BLOCKS.filter((name) => parsed.missingBlocks.includes(name));
      if (missing.length > 0) markerMissing.push(`${indexPath}: ${missing.join(", ")}`);
    }
    const displayed = parsed.noteEntries.map((entry) => entry.displayedNumber);
    const expected = displayed.map((_, index) => index + 1);
    if (displayed.some((value, index) => value !== expected[index])) numberingErrors.push(indexPath);
    for (const entry of parsed.noteEntries) {
      const owners = noteCoverage.get(entry.targetPath) ?? [];
      owners.push(indexPath);
      noteCoverage.set(entry.targetPath, owners);
      const record = input.records.get(entry.targetPath);
      if (!input.sourceNotePaths.has(entry.targetPath) && !record?.summary.includes(MISSING_MARKER)) {
        brokenNoteLinks.add(entry.targetPath);
      }
    }
    for (const entry of parsed.childEntries) {
      if (!entry.targetIndexPath) continue;
      const parents = childCoverage.get(entry.targetIndexPath) ?? [];
      parents.push(indexPath);
      childCoverage.set(entry.targetIndexPath, parents);
      if (!input.indexDocuments.has(entry.targetIndexPath)) brokenChildLinks.add(entry.targetIndexPath);
    }
  }

  const coverageMissing = [...input.sourceNotePaths].filter((path) => !noteCoverage.has(path)).sort();
  const duplicateCoverage = [...input.sourceNotePaths].filter((path) => (noteCoverage.get(path)?.length ?? 0) > 1).sort();
  const misplacedCoverage = [...input.sourceNotePaths].filter((path) => {
    const owners = noteCoverage.get(path);
    return owners?.length === 1 && owners[0] !== input.topology.ownerByNote.get(path);
  }).sort();
  const liftLimitViolations = [...input.sourceNotePaths].filter((path) => {
    const ownerIndex = input.topology.ownerByNote.get(path);
    if (!ownerIndex) return true;
    return pathDepth(parentPath(path)) - pathDepth(parentPath(ownerIndex)) > input.settings.maxNoteLift;
  }).sort();

  const expectedParentByChild = new Map<string, string>();
  for (const directory of input.topology.selectedDirectories) {
    if (!directory) continue;
    expectedParentByChild.set(indexPathForDirectory(directory), indexPathForDirectory(parentPath(directory)));
  }
  const childCoverageMissing = [...expectedParentByChild].filter(([child]) => !childCoverage.has(child)).map(([child]) => child).sort();
  const duplicateChildCoverage = [...expectedParentByChild].filter(([child]) => (childCoverage.get(child)?.length ?? 0) > 1).map(([child]) => child).sort();
  const misplacedChildCoverage = [...expectedParentByChild].filter(([child, expectedParent]) => {
    const parents = childCoverage.get(child);
    return parents?.length === 1 && parents[0] !== expectedParent;
  }).map(([child]) => child).sort();

  const rootParsed = input.indexDocuments.get("内容索引.md");
  if (!rootParsed) rootNavigationErrors.push("missing_root_index");
  else {
    const rootChildren = parseIndex("内容索引.md", rootParsed).childEntries
      .map((entry) => entry.targetIndexPath)
      .filter((path): path is string => Boolean(path))
      .sort();
    const expectedRootChildren = [...input.topology.selectedDirectories]
      .filter((directory) => pathDepth(directory) === 1)
      .map(indexPathForDirectory)
      .sort();
    if (JSON.stringify(rootChildren) !== JSON.stringify(expectedRootChildren)) rootNavigationErrors.push("root_children_not_first_level");
  }

  return {
    sourceNotes: input.sourceNotePaths.size,
    indexes: input.indexDocuments.size,
    coverageMissing,
    duplicateCoverage,
    misplacedCoverage,
    liftLimitViolations,
    childCoverageMissing,
    duplicateChildCoverage,
    misplacedChildCoverage,
    brokenNoteLinks: [...brokenNoteLinks].sort(),
    brokenChildLinks: [...brokenChildLinks].sort(),
    markerMissing: markerMissing.sort(),
    numberingErrors: numberingErrors.sort(),
    rootNavigationErrors
  };
}
