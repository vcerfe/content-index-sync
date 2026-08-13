import { INDEX_FILENAME, NON_CONTENT_ROOTS, TECHNICAL_DIRECTORY_NAMES } from "./constants";

export function normalizeVaultPath(value: string): string {
  const parts: string[] = [];
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error(`Path escapes vault root: ${value}`);
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

export function parentPath(value: string): string {
  const normalized = normalizeVaultPath(value);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? "" : normalized.slice(0, index);
}

export function basename(value: string): string {
  const normalized = normalizeVaultPath(value);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

export function stem(value: string): string {
  const name = basename(value);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

export function pathDepth(value: string): number {
  const normalized = normalizeVaultPath(value);
  return normalized ? normalized.split("/").length : 0;
}

export function isWithin(value: string, scope: string): boolean {
  const normalizedValue = normalizeVaultPath(value);
  const normalizedScope = normalizeVaultPath(scope);
  return !normalizedScope || normalizedValue === normalizedScope || normalizedValue.startsWith(`${normalizedScope}/`);
}

export function indexPathForDirectory(directoryPath: string): string {
  const normalized = normalizeVaultPath(directoryPath);
  return normalized ? `${normalized}/${INDEX_FILENAME}` : INDEX_FILENAME;
}

export function directoryForIndexPath(indexPath: string): string {
  return parentPath(indexPath);
}

export function ancestorsInclusive(directoryPath: string): string[] {
  const normalized = normalizeVaultPath(directoryPath);
  if (!normalized) return [""];
  const parts = normalized.split("/");
  return ["", ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))];
}

export function immediateChildBranch(ownerDirectory: string, noteDirectory: string): string | null {
  if (!isWithin(noteDirectory, ownerDirectory) || noteDirectory === ownerDirectory) return null;
  const ownerDepth = pathDepth(ownerDirectory);
  return noteDirectory.split("/").slice(0, ownerDepth + 1).join("/");
}

export function relativePath(fromDirectory: string, targetPath: string): string {
  const fromParts = normalizeVaultPath(fromDirectory).split("/").filter(Boolean);
  const targetParts = normalizeVaultPath(targetPath).split("/").filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < targetParts.length && fromParts[common] === targetParts[common]) common += 1;
  return [...fromParts.slice(common).map(() => ".."), ...targetParts.slice(common)].join("/") || ".";
}

export function shouldSkipPath(path: string): boolean {
  const parts = normalizeVaultPath(path).split("/").filter(Boolean);
  if (parts.length === 0) return false;
  const first = parts[0];
  if (first && NON_CONTENT_ROOTS.has(first)) return true;
  return parts.some((part) => TECHNICAL_DIRECTORY_NAMES.has(part));
}

export function markdownAnchor(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\\/]/g, " ")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}
