import { stem } from "./path-utils";

function isoDate(year: number, month: number, day: number): string | null {
  if (year < 100) year += 2000;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year
    || candidate.getUTCMonth() !== month - 1
    || candidate.getUTCDate() !== day
  ) return null;
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

export function parseDateValue(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().replace(/^['"]|['"]$/g, "");
  const match = cleaned.match(/^(?<year>20\d{2}|\d{2})[-./年](?<month>\d{1,2})[-./月](?<day>\d{1,2})(?:日)?(?:\b|$)/u);
  if (!match?.groups) return null;
  return isoDate(Number(match.groups.year), Number(match.groups.month), Number(match.groups.day));
}

export function parseDateFromPath(path: string): string | null {
  const name = stem(path);
  const patterns = [
    /^(?<year>20\d{2})[-._](?<month>\d{1,2})[-._](?<day>\d{1,2})(?:\b|｜|\s|$)/u,
    /^(?<year>\d{2})-(?<month>\d{1,2})-(?<day>\d{1,2})(?:\b|｜|\s|$)/u,
    /^(?<year>20\d{2})年(?<month>\d{1,2})月(?<day>\d{1,2})日/u
  ];
  for (const pattern of patterns) {
    const match = name.match(pattern);
    if (!match?.groups) continue;
    const parsed = isoDate(Number(match.groups.year), Number(match.groups.month), Number(match.groups.day));
    if (parsed) return parsed;
  }
  return null;
}

export function parseDateFromOpeningBody(body: string): string | null {
  const opening = body.slice(0, 1200);
  const match = opening.match(/(?:^|\n)\s*(?<year>20\d{2})[-./年](?<month>\d{1,2})[-./月](?<day>\d{1,2})(?:日)?(?:\s|$)/u);
  if (!match?.groups) return null;
  return isoDate(Number(match.groups.year), Number(match.groups.month), Number(match.groups.day));
}
