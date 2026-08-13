import { TODO_MARKER } from "../domain/constants";
import type { NoteRecord, RuntimeState, SummaryStatus, TitleSource } from "../domain/model";
import type { LegacyRuntimeState } from "../infrastructure/runtime-repository";

function stringValue(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value ? value : null;
}

function statusValue(value: unknown): SummaryStatus {
  return ["done", "todo", "review", "missing", "moved", "private"].includes(String(value))
    ? value as SummaryStatus
    : "todo";
}

export function convertLegacyState(value: LegacyRuntimeState | null, now: string): RuntimeState | null {
  if (!value?.files) return null;
  const notes: Record<string, NoteRecord> = {};
  for (const [path, raw] of Object.entries(value.files)) {
    const activityAt = stringValue(raw, "task_changed_at")
      ?? stringValue(raw, "first_seen_at")
      ?? stringValue(raw, "last_seen")
      ?? now;
    const firstSeenAt = stringValue(raw, "first_seen_at") ?? stringValue(raw, "last_seen") ?? activityAt;
    const status = statusValue(raw.summary_status);
    notes[path] = {
      path,
      rawHash: stringValue(raw, "hash") ?? "",
      semanticHash: stringValue(raw, "hash") ?? "",
      indexFieldsHash: "",
      size: Number(raw.size ?? 0),
      mtime: 0,
      ownerIndex: stringValue(raw, "owner_index") ?? "内容索引.md",
      fileStatus: raw.file_status === "missing" ? "missing" : "present",
      summaryStatus: status,
      summary: stringValue(raw, "summary") ?? TODO_MARKER,
      title: stringValue(raw, "title") ?? path,
      titleSource: "index-manual" as TitleSource,
      importance: null,
      contentRole: null,
      sourceType: null,
      contentDate: null,
      activityAt: activityAt.includes("T") ? activityAt : `${activityAt}T00:00:00Z`,
      firstSeenAt: firstSeenAt.includes("T") ? firstSeenAt : `${firstSeenAt}T00:00:00Z`,
      lastSeenAt: now
    };
  }
  return { schemaVersion: 2, topologyVersion: 1, generatedAt: now, notes };
}
