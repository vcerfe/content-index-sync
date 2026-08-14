import assert from "node:assert/strict";
import test from "node:test";
import { deepMaintenanceDue, DEFAULT_SETTINGS, loadContentIndexSettings } from "../../src/application/settings";

test("partial 2.0 settings receive defaults and normalized path lists", () => {
  const loaded = loadContentIndexSettings({
    schemaVersion: 2,
    excludedFolders: ["B\\Child", "A/./Child", "B/Child"],
    chronologicalFolders: []
  });
  assert.equal(loaded.noteCapacity, DEFAULT_SETTINGS.noteCapacity);
  assert.deepEqual(loaded.excludedFolders, ["A/Child", "B/Child"]);
  assert.deepEqual(loaded.chronologicalFolders, []);
});

test("legacy settings migrate only supported fields", () => {
  const loaded = loadContentIndexSettings({
    excludeFolders: ["Legacy\\Ignored"],
    fileOpenMode: "split",
    lastRunAt: "2026-08-01T00:00:00Z",
    noteCapacity: 99
  });
  assert.deepEqual(loaded.excludedFolders, ["Legacy/Ignored"]);
  assert.equal(loaded.fileOpenMode, "split");
  assert.equal(loaded.lastSuccessfulSyncAt, "2026-08-01T00:00:00Z");
  assert.equal(loaded.noteCapacity, DEFAULT_SETTINGS.noteCapacity);
});

test("corrupt persisted settings fail explicitly instead of entering production", () => {
  const invalidValues = [
    { automaticIncrementalSync: "yes" },
    { modifyDebounceMs: 999 },
    { deepMaintenanceIntervalDays: 0 },
    { noteCapacity: 3 },
    { visibleItemCapacity: 151 },
    { maxNoteLift: -1 },
    { recentCount: 21 },
    { fileOpenMode: "window" },
    { excludedFolders: "A" },
    { excludedFolders: ["../outside"] },
    { lastSuccessfulSyncAt: 123 }
  ];
  for (const value of invalidValues) {
    assert.throws(() => loadContentIndexSettings({ schemaVersion: 2, ...value }), undefined, JSON.stringify(value));
  }
});

test("deep maintenance due handles disabled, missing, invalid, recent, and expired timestamps", () => {
  const now = Date.parse("2026-08-14T00:00:00Z");
  assert.equal(deepMaintenanceDue({ ...DEFAULT_SETTINGS, deepMaintenanceEnabled: false }, now), false);
  assert.equal(deepMaintenanceDue({ ...DEFAULT_SETTINGS, lastDeepMaintenanceAt: null }, now), true);
  assert.equal(deepMaintenanceDue({ ...DEFAULT_SETTINGS, lastDeepMaintenanceAt: "invalid" }, now), true);
  assert.equal(deepMaintenanceDue({ ...DEFAULT_SETTINGS, lastDeepMaintenanceAt: "2026-08-13T00:00:00Z" }, now), false);
  assert.equal(deepMaintenanceDue({ ...DEFAULT_SETTINGS, lastDeepMaintenanceAt: "2026-08-07T00:00:00Z" }, now), true);
});
