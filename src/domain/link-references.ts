import { resolveIndexLink } from "./index-parser";
import { normalizeVaultPath } from "./path-utils";

const MARKDOWN_LINK = /!?(?:\[[^\]]*\])\((?<target><[^>]*>|(?:\\\)|[^)])*)\)/gu;
const WIKI_LINK = /!?\[\[(?<target>[^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/gu;

function visibleMarkdown(text: string): string {
  const lines: string[] = [];
  let fence: { character: "`" | "~"; length: number } | null = null;
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    const marker = line.match(/^\s{0,3}(?<marker>`{3,}|~{3,})/u)?.groups?.marker;
    if (marker) {
      const character = marker[0] as "`" | "~";
      if (fence?.character === character && marker.length >= fence.length) fence = null;
      else if (!fence) fence = { character, length: marker.length };
      continue;
    }
    if (!fence) lines.push(line);
  }
  return lines.join("\n");
}

function decodedTarget(value: string): string {
  const unwrapped = value.startsWith("<") && value.endsWith(">") ? value.slice(1, -1) : value;
  try {
    return decodeURIComponent(unwrapped.replaceAll("\\)", ")").trim());
  } catch {
    return unwrapped.replaceAll("\\)", ")").trim();
  }
}

function referenceCandidates(sourcePath: string, rawTarget: string, wiki: boolean): Set<string> {
  let target = decodedTarget(rawTarget).split("#", 1)[0] ?? "";
  if (!target || /^(?:https?|mailto|obsidian):/iu.test(target)) return new Set();
  if (wiki && !target.toLowerCase().endsWith(".md")) target = `${target}.md`;
  const candidates = new Set<string>();
  const relative = resolveIndexLink(sourcePath, target);
  if (relative) candidates.add(relative);
  try {
    candidates.add(normalizeVaultPath(target));
  } catch {
    // A root-relative interpretation may escape the vault while the source-relative one remains valid.
  }
  return candidates;
}

export function externalIndexReferencesFromText(
  indexPaths: Iterable<string>,
  sourceTexts: ReadonlyMap<string, string>
): Map<string, string[]> {
  const indexes = new Set(indexPaths);
  const references = new Map<string, Set<string>>();
  const record = (sourcePath: string, candidate: string): void => {
    if (!indexes.has(candidate)) return;
    const sources = references.get(candidate) ?? new Set<string>();
    sources.add(sourcePath);
    references.set(candidate, sources);
  };
  for (const [sourcePath, rawText] of sourceTexts) {
    const text = visibleMarkdown(rawText);
    for (const match of text.matchAll(MARKDOWN_LINK)) {
      for (const candidate of referenceCandidates(sourcePath, match.groups?.target ?? "", false)) {
        record(sourcePath, candidate);
      }
    }
    for (const match of text.matchAll(WIKI_LINK)) {
      for (const candidate of referenceCandidates(sourcePath, match.groups?.target ?? "", true)) {
        record(sourcePath, candidate);
      }
    }
  }
  return new Map([...references].map(([indexPath, sources]) => [indexPath, [...sources].sort()]));
}
