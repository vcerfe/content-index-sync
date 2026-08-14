import { DEFAULT_MARKER_COLOR, KNOWN_MARKERS } from "./constants";

const escapedMarkers = KNOWN_MARKERS
  .map((marker) => marker.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
  .join("|");

const COLORED_MARKER = new RegExp(
  `<font\\b[^>]*>\\s*(${escapedMarkers})\\s*</font>`,
  "giu"
);

const HEX_COLOR = /^#[0-9a-f]{6}$/iu;

export function normalizeMarkerColor(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_MARKER_COLOR;
  if (typeof value !== "string") throw new Error("待整理标记颜色必须是六位十六进制颜色。");
  const normalized = value.trim().toLowerCase();
  if (!HEX_COLOR.test(normalized)) throw new Error("待整理标记颜色必须使用 #rrggbb 格式。");
  return normalized;
}

export function normalizeSummaryPresentation(summary: string): string {
  return summary.replace(COLORED_MARKER, "$1").trim();
}

export function renderSummaryPresentation(summary: string, markerColor = DEFAULT_MARKER_COLOR): string {
  const normalized = normalizeSummaryPresentation(summary);
  const marker = KNOWN_MARKERS.find((candidate) => {
    return normalized === candidate
      || normalized.startsWith(`${candidate}：`)
      || normalized.startsWith(`${candidate}:`);
  });
  if (!marker) return normalized;
  return `<font color="${normalizeMarkerColor(markerColor)}">${marker}</font>${normalized.slice(marker.length)}`;
}
