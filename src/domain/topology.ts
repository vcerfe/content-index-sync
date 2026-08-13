import type { ContentIndexSettings, IndexNode, IndexTopology } from "./model";
import {
  ancestorsInclusive,
  immediateChildBranch,
  indexPathForDirectory,
  isWithin,
  normalizeVaultPath,
  parentPath,
  pathDepth
} from "./path-utils";

interface DirectoryTree {
  contentDirectories: Set<string>;
  directContentChildren: Map<string, string[]>;
  descendantNoteCount: Map<string, number>;
}

function buildDirectoryTree(notePaths: ReadonlySet<string>): DirectoryTree {
  const contentDirectories = new Set<string>([""]);
  const descendantNoteCount = new Map<string, number>();
  for (const notePath of notePaths) {
    const noteDirectory = parentPath(notePath);
    for (const ancestor of ancestorsInclusive(noteDirectory)) {
      contentDirectories.add(ancestor);
      descendantNoteCount.set(ancestor, (descendantNoteCount.get(ancestor) ?? 0) + 1);
    }
  }
  const directContentChildren = new Map<string, string[]>();
  for (const directory of contentDirectories) {
    if (!directory) continue;
    const parent = parentPath(directory);
    const children = directContentChildren.get(parent) ?? [];
    children.push(directory);
    directContentChildren.set(parent, children);
  }
  for (const children of directContentChildren.values()) children.sort(stablePathCompare);
  return { contentDirectories, directContentChildren, descendantNoteCount };
}

function stablePathCompare(left: string, right: string): number {
  return left.localeCompare(right, "zh-CN", { numeric: true, sensitivity: "base" }) || left.localeCompare(right);
}

function selectedWithAncestorClosure(notePaths: ReadonlySet<string>, forcedDirectories: string[]): Set<string> {
  const selected = new Set<string>([""]);
  for (const notePath of notePaths) {
    const parts = normalizeVaultPath(notePath).split("/");
    if (parts.length > 1 && parts[0]) selected.add(parts[0]);
  }
  for (const rawDirectory of forcedDirectories) {
    const directory = normalizeVaultPath(rawDirectory);
    for (const ancestor of ancestorsInclusive(directory)) selected.add(ancestor);
  }
  return selected;
}

function assignOwners(notePaths: ReadonlySet<string>, selected: ReadonlySet<string>): Map<string, string> {
  const owners = new Map<string, string>();
  for (const notePath of notePaths) {
    const candidates = ancestorsInclusive(parentPath(notePath)).filter((directory) => selected.has(directory));
    const owner = candidates.sort((left, right) => pathDepth(right) - pathDepth(left))[0];
    if (owner === undefined) throw new Error(`No owner index for ${notePath}`);
    owners.set(notePath, owner);
  }
  return owners;
}

function groupOwnedNotes(ownerByNote: ReadonlyMap<string, string>): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const [notePath, owner] of ownerByNote) {
    const notes = grouped.get(owner) ?? [];
    notes.push(notePath);
    grouped.set(owner, notes);
  }
  for (const notes of grouped.values()) notes.sort(stablePathCompare);
  return grouped;
}

function chooseBranch(
  owner: string,
  ownedNotes: string[],
  selected: ReadonlySet<string>,
  settings: ContentIndexSettings,
  directContentDirectoryCount: number
): string | null {
  const branchNotes = new Map<string, string[]>();
  for (const notePath of ownedNotes) {
    const branch = immediateChildBranch(owner, parentPath(notePath));
    if (!branch || selected.has(branch)) continue;
    const notes = branchNotes.get(branch) ?? [];
    notes.push(notePath);
    branchNotes.set(branch, notes);
  }
  const candidates = [...branchNotes].sort((left, right) => {
    return right[1].length - left[1].length || stablePathCompare(left[0], right[0]);
  });
  const liftCandidates = candidates.filter(([, notes]) => {
    return notes.some((notePath) => pathDepth(parentPath(notePath)) - pathDepth(owner) > settings.maxNoteLift);
  });
  if (liftCandidates[0]) return liftCandidates[0][0];
  const visibleItems = ownedNotes.length + directContentDirectoryCount;
  if (ownedNotes.length > settings.noteCapacity || visibleItems > settings.visibleItemCapacity) {
    return candidates[0]?.[0] ?? null;
  }
  return null;
}

export function buildIndexTopology(
  notePaths: ReadonlySet<string>,
  settings: ContentIndexSettings
): IndexTopology {
  const tree = buildDirectoryTree(notePaths);
  const selected = selectedWithAncestorClosure(notePaths, settings.alwaysIndexFolders);
  const selectionReasons = new Map<string, Set<string>>();
  selectionReasons.set("", new Set(["root"]));
  for (const directory of selected) {
    if (!directory) continue;
    const reason = pathDepth(directory) === 1 ? "first_level" : "forced";
    selectionReasons.set(directory, new Set([reason]));
  }

  while (true) {
    const ownerByNote = assignOwners(notePaths, selected);
    const notesByOwner = groupOwnedNotes(ownerByNote);
    const additions = new Map<string, string>();
    const orderedOwners = [...selected].sort((left, right) => pathDepth(left) - pathDepth(right) || stablePathCompare(left, right));
    for (const owner of orderedOwners) {
      const ownedNotes = notesByOwner.get(owner) ?? [];
      const chosen = chooseBranch(
        owner,
        ownedNotes,
        selected,
        settings,
        tree.directContentChildren.get(owner)?.length ?? 0
      );
      if (!chosen) continue;
      const liftRequired = ownedNotes.some((notePath) => {
        return isWithin(parentPath(notePath), chosen)
          && pathDepth(parentPath(notePath)) - pathDepth(owner) > settings.maxNoteLift;
      });
      additions.set(chosen, liftRequired ? "lift_limit" : "capacity");
    }
    if (additions.size === 0) break;
    for (const [directory, reason] of additions) {
      selected.add(directory);
      const reasons = selectionReasons.get(directory) ?? new Set<string>();
      reasons.add(reason);
      selectionReasons.set(directory, reasons);
    }
  }

  const ownerByNote = assignOwners(notePaths, selected);
  const notesByOwner = groupOwnedNotes(ownerByNote);
  const nodes = new Map<string, IndexNode>();
  const overlongIndexes: string[] = [];

  for (const directory of [...selected].sort(stablePathCompare)) {
    const ownedNotes = notesByOwner.get(directory) ?? [];
    const directContentDirectories = tree.directContentChildren.get(directory) ?? [];
    const childIndexes = directContentDirectories.filter((child) => selected.has(child));
    const visibleItemCount = ownedNotes.length + directContentDirectories.length;
    const maxManagedLift = Math.max(
      0,
      ...ownedNotes.map((notePath) => pathDepth(parentPath(notePath)) - pathDepth(directory))
    );
    let overlongReason: IndexNode["overlongReason"] = null;
    if (ownedNotes.length > settings.noteCapacity) overlongReason = "leaf_capacity";
    else if (visibleItemCount > settings.visibleItemCapacity) overlongReason = "directory_count";
    const indexPath = indexPathForDirectory(directory);
    if (overlongReason) overlongIndexes.push(indexPath);
    nodes.set(indexPath, {
      directoryPath: directory,
      indexPath,
      ownedNotes,
      directContentDirectories,
      childIndexes: childIndexes.map(indexPathForDirectory),
      descendantNoteCount: tree.descendantNoteCount.get(directory) ?? 0,
      visibleItemCount,
      maxManagedLift,
      selectionReasons: [...(selectionReasons.get(directory) ?? [])].sort(),
      overlongReason
    });
  }

  return {
    selectedDirectories: selected,
    ownerByNote: new Map([...ownerByNote].map(([note, directory]) => [note, indexPathForDirectory(directory)])),
    nodes,
    overlongIndexes: overlongIndexes.sort(stablePathCompare)
  };
}
