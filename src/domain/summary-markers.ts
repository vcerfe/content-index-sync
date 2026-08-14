import { KNOWN_MARKERS } from "./constants";

const escapedMarkers = KNOWN_MARKERS
  .map((marker) => marker.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
  .join("|");

const COLORED_MARKER = new RegExp(
  `<font\\s+color\\s*=\\s*(?:"#ff0000"|'#ff0000'|#ff0000)\\s*>\\s*(${escapedMarkers})\\s*</font>`,
  "giu"
);

export function normalizeSummaryPresentation(summary: string): string {
  return summary.replace(COLORED_MARKER, "$1").trim();
}

export function renderSummaryPresentation(summary: string): string {
  const normalized = normalizeSummaryPresentation(summary);
  const marker = KNOWN_MARKERS.find((candidate) => {
    return normalized === candidate
      || normalized.startsWith(`${candidate}：`)
      || normalized.startsWith(`${candidate}:`);
  });
  if (!marker) return normalized;
  return `<font color="#ff0000">${marker}</font>${normalized.slice(marker.length)}`;
}
