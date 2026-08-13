import { createHash } from "node:crypto";
import type { ParsedMetadata } from "./model";
import { parseDateFromOpeningBody, parseDateFromPath, parseDateValue } from "./dates";
import { stem } from "./path-utils";

interface FrontmatterResult {
  values: Map<string, string>;
  body: string;
}

function stripYamlScalar(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, "").trim();
}

export function parseFrontmatter(text: string): FrontmatterResult {
  const normalized = text.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return { values: new Map(), body: normalized };
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { values: new Map(), body: normalized };
  const values = new Map<string, string>();
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = line.match(/^(?<key>[A-Za-z_][A-Za-z0-9_-]*):\s*(?<value>.*)$/u);
    if (!match?.groups) continue;
    const { key = "", value = "" } = match.groups;
    if (!key || !value.trim()) continue;
    values.set(key.toLowerCase(), stripYamlScalar(value));
  }
  return { values, body: normalized.slice(end + 4).replace(/^\n/, "") };
}

function firstHeading(body: string): string | null {
  let inFence = false;
  for (const line of body.split("\n")) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#\s+(?<title>.+?)\s*$/u);
    if (match?.groups?.title) return match.groups.title;
  }
  return null;
}

export function normalizeImportance(value: string | null): string | null {
  if (!value) return null;
  const cleaned = stripYamlScalar(value);
  const match = cleaned.match(/^(?<grade>[SABCD])(?:\s*[|｜].*)?$/iu);
  return match?.groups?.grade ? match.groups.grade.toUpperCase() : cleaned;
}

export function parseMetadata(path: string, text: string): ParsedMetadata {
  const { values, body } = parseFrontmatter(text);
  const frontmatterTitle = values.get("title");
  const heading = firstHeading(body);
  const automaticTitle = frontmatterTitle || heading || stem(path);
  const automaticTitleSource = frontmatterTitle ? "frontmatter" : heading ? "heading" : "filename";
  const contentDate = [
    values.get("date"),
    values.get("created"),
    values.get("updated")
  ].map(parseDateValue).find(Boolean) ?? parseDateFromPath(path) ?? parseDateFromOpeningBody(body);
  return {
    automaticTitle,
    automaticTitleSource,
    importance: normalizeImportance(values.get("importance") ?? null),
    contentRole: values.get("content_role") ?? null,
    sourceType: values.get("source_type") ?? null,
    contentDate: contentDate ?? null
  };
}

export function semanticText(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n");
  let content = normalized;
  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---", 4);
    if (end !== -1) {
      const ignoredFields = /^(?:title|aliases|tags|content_role|source_type|importance|date|created|updated):/iu;
      const frontmatter = normalized.slice(4, end).split("\n").filter((line) => !ignoredFields.test(line.trim())).join("\n");
      content = `---\n${frontmatter}\n---${normalized.slice(end + 4)}`;
    }
  }
  return content
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function indexFieldsHash(metadata: ParsedMetadata): string {
  return sha256(JSON.stringify(metadata));
}
