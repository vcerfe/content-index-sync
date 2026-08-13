import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import { loadContentIndexSettings } from "../application/settings";
import { convertLegacyState } from "../application/legacy-migration";
import { INDEX_FILENAME } from "../domain/constants";
import { indexFieldsHash, parseMetadata, semanticText, sha256 } from "../domain/metadata";
import type { ContentIndexSettings, RuntimeState, ScannedNote, SyncPlan, TransactionRecord } from "../domain/model";
import { buildSyncPlan } from "../domain/planner";
import { isWithin, normalizeVaultPath, shouldSkipPath } from "../domain/path-utils";
import { validateIndexDocuments, validationFailureCount } from "../domain/validator";
import type { LegacyRuntimeState } from "../infrastructure/runtime-repository";

interface CliArguments {
  command: "preview" | "apply" | "validate";
  vault: string;
}

interface FileSnapshot {
  notes: ScannedNote[];
  indexes: Map<string, string>;
  sourceTexts: Map<string, string>;
}

const RUNTIME_BACKUP_PATHS = [
  ".obsidian/plugins/content-index-sync/data.json",
  ".obsidian/plugins/content-index-sync/runtime/state.json",
  ".obsidian/plugins/content-index-sync/runtime/state-v2.json",
  ".obsidian/plugins/content-index-sync/runtime/tasks.json",
  ".obsidian/plugins/content-index-sync/runtime/TODO.md"
] as const;

function parseArguments(argv: string[]): CliArguments {
  const command = argv[0];
  if (!command || !["preview", "apply", "validate"].includes(command)) {
    throw new Error("Usage: node dist/migrate.mjs <preview|apply|validate> --vault <path>");
  }
  const vaultIndex = argv.indexOf("--vault");
  const vault = vaultIndex >= 0 ? argv[vaultIndex + 1] : process.cwd();
  if (!vault) throw new Error("--vault requires a path");
  return { command: command as CliArguments["command"], vault: path.resolve(vault) };
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, text, "utf8");
  await fs.rename(temporary, file);
}

function vaultFile(vault: string, relativePath: string): string {
  const target = path.resolve(vault, ...normalizeVaultPath(relativePath).split("/"));
  const relative = path.relative(vault, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Path escapes vault root: ${relativePath}`);
  return target;
}

async function walk(directory: string, vault: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const full = path.join(directory, entry.name);
    const relative = normalizeVaultPath(path.relative(vault, full));
    if (entry.isSymbolicLink() || shouldSkipPath(relative)) continue;
    if (entry.isDirectory()) files.push(...await walk(full, vault));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

async function ignoreMatcher(vault: string): Promise<Ignore> {
  const matcher = ignore();
  try {
    matcher.add(await fs.readFile(path.join(vault, ".gitignore"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return matcher;
}

function included(relativePath: string, settings: ContentIndexSettings, matcher: Ignore): boolean {
  if (!relativePath.toLowerCase().endsWith(".md") || shouldSkipPath(relativePath)) return false;
  if (settings.excludedFolders.some((folder) => isWithin(relativePath, folder))) return false;
  return !matcher.ignores(relativePath);
}

async function scanVault(vault: string, settings: ContentIndexSettings): Promise<FileSnapshot> {
  const matcher = await ignoreMatcher(vault);
  const notes: ScannedNote[] = [];
  const indexes = new Map<string, string>();
  const sourceTexts = new Map<string, string>();
  for (const relativePath of await walk(vault, vault)) {
    if (!included(relativePath, settings, matcher)) continue;
    const text = await fs.readFile(vaultFile(vault, relativePath), "utf8");
    if (path.posix.basename(relativePath) === INDEX_FILENAME) {
      indexes.set(relativePath, text);
      continue;
    }
    sourceTexts.set(relativePath, text);
    const stat = await fs.stat(vaultFile(vault, relativePath));
    const metadata = parseMetadata(relativePath, text);
    notes.push({
      path: relativePath,
      rawHash: sha256(text),
      semanticHash: sha256(semanticText(text)),
      indexFieldsHash: indexFieldsHash(metadata),
      size: stat.size,
      mtime: stat.mtimeMs,
      ...metadata
    });
  }
  return { notes, indexes, sourceTexts };
}

function externalIndexReferences(snapshot: FileSnapshot): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const indexPaths = new Set(snapshot.indexes.keys());
  for (const [sourcePath, text] of snapshot.sourceTexts) {
    if (!text.includes(INDEX_FILENAME)) continue;
    for (const indexPath of indexPaths) {
      const targetName = path.posix.basename(path.posix.dirname(indexPath));
      if (text.includes(indexPath) || text.includes(`${targetName}/${INDEX_FILENAME}`) || text.includes(`[[${indexPath}`)) {
        const sources = result.get(indexPath) ?? [];
        sources.push(sourcePath);
        result.set(indexPath, sources);
      }
    }
  }
  return result;
}

function summary(plan: SyncPlan): Record<string, number> {
  return {
    source_notes: plan.validation.sourceNotes,
    target_indexes: plan.validation.indexes,
    writes: plan.writes.length,
    deletions: plan.deletions.length,
    blocked_deletions: plan.blockedDeletions.length,
    blocked_changes: plan.blockedChanges.length,
    new_files: plan.newFiles.length,
    changed_files: plan.changedFiles.length,
    missing_files: plan.missingFiles.length,
    moved_files: plan.movedFiles.size,
    tasks: plan.tasks.length,
    overlong_indexes: plan.topology.overlongIndexes.length,
    validation_failures: validationFailureCount(plan.validation)
  };
}

async function buildMigrationPlan(vault: string): Promise<{ plan: SyncPlan; settings: ContentIndexSettings; configPath: string }> {
  const pluginPath = path.join(vault, ".obsidian", "plugins", "content-index-sync");
  const configPath = path.join(pluginPath, "data.json");
  const settings = loadContentIndexSettings(await readJson<unknown>(configPath));
  const legacy = await readJson<LegacyRuntimeState>(path.join(pluginPath, "runtime", "state.json"));
  const previousState = await readJson<RuntimeState>(path.join(pluginPath, "runtime", "state-v2.json"))
    ?? convertLegacyState(legacy, new Date().toISOString());
  const snapshot = await scanVault(vault, settings);
  const plan = buildSyncPlan({
    mode: "migration",
    now: new Date().toISOString(),
    scannedNotes: snapshot.notes,
    existingIndexes: snapshot.indexes,
    previousState,
    settings,
    externalIndexReferences: externalIndexReferences(snapshot)
  });
  return { plan, settings, configPath };
}

function timestamp(): string {
  return new Date().toISOString().replaceAll(":", "").replaceAll("-", "").replace(/\.\d{3}Z$/u, "Z");
}

async function backupMigration(vault: string, plan: SyncPlan): Promise<string> {
  const root = path.join(vault, ".obsidian", "plugins", "content-index-sync", "runtime", "backups", `migration-v2-${timestamp()}`);
  const indexesRoot = path.join(root, "indexes-before");
  await fs.mkdir(indexesRoot, { recursive: true });
  const files: Array<{ path: string; size: number; sha256: string }> = [];
  for (const indexPath of new Set([...plan.writes.map((write) => write.path), ...plan.deletions])) {
    try {
      const text = await fs.readFile(vaultFile(vault, indexPath));
      const target = path.join(indexesRoot, ...indexPath.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
      files.push({ path: `indexes-before/${indexPath}`, size: text.length, sha256: createHash("sha256").update(text).digest("hex") });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const relative of RUNTIME_BACKUP_PATHS) {
    try {
      const content = await fs.readFile(vaultFile(vault, relative));
      const target = path.join(root, "runtime-before", path.basename(relative));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
      files.push({ path: `runtime-before/${path.basename(relative)}`, size: content.length, sha256: createHash("sha256").update(content).digest("hex") });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await fs.writeFile(path.join(root, "plan-summary.json"), `${JSON.stringify(summary(plan), null, 2)}\n`, "utf8");
  await fs.writeFile(path.join(root, "SHA256SUMS.json"), `${JSON.stringify(files, null, 2)}\n`, "utf8");
  for (const item of files) {
    const actual = createHash("sha256").update(await fs.readFile(path.join(root, ...item.path.split("/")))).digest("hex");
    if (actual !== item.sha256) throw new Error(`Migration backup hash failed: ${item.path}`);
  }
  return root;
}

async function removeFileIfPresent(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function restoreMigration(vault: string, backupPath: string, plan: SyncPlan, trashRoot: string): Promise<void> {
  const changedIndexes = new Set([...plan.writes.map((write) => write.path), ...plan.deletions]);
  for (const indexPath of changedIndexes) {
    const backupFile = path.join(backupPath, "indexes-before", ...indexPath.split("/"));
    const target = vaultFile(vault, indexPath);
    try {
      await writeAtomic(target, await fs.readFile(backupFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await removeFileIfPresent(target);
    }
  }
  for (const relative of RUNTIME_BACKUP_PATHS) {
    const backupFile = path.join(backupPath, "runtime-before", path.basename(relative));
    const target = vaultFile(vault, relative);
    try {
      await writeAtomic(target, await fs.readFile(backupFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await removeFileIfPresent(target);
    }
  }
  const expectedTrashParent = path.resolve(vault, ".trash", "content-index-sync-v2-migration");
  const resolvedTrashRoot = path.resolve(trashRoot);
  if (resolvedTrashRoot.startsWith(`${expectedTrashParent}${path.sep}`)) {
    await fs.rm(resolvedTrashRoot, { recursive: true, force: true });
  }
}

async function saveRuntime(vault: string, plan: SyncPlan, settings: ContentIndexSettings, configPath: string): Promise<void> {
  const runtime = path.join(vault, ".obsidian", "plugins", "content-index-sync", "runtime");
  await writeAtomic(path.join(runtime, "state-v2.json"), `${JSON.stringify(plan.nextState, null, 2)}\n`);
  await writeAtomic(path.join(runtime, "tasks.json"), `${JSON.stringify({ schema_version: 2, generated_at: plan.generatedAt, task_count: plan.tasks.length, tasks: plan.tasks }, null, 2)}\n`);
  const todo = ["# 内容索引待整理清单", "", `生成时间：${plan.generatedAt}`, "", ...plan.tasks.map((task) => `- ${task.status}｜\`${task.sourceNote ?? task.indexPath ?? task.ownerIndex ?? "未知路径"}\`｜${task.actionHint}`)];
  await writeAtomic(path.join(runtime, "TODO.md"), `${todo.join("\n").trimEnd()}\n`);
  settings.migrationCompleted = true;
  settings.lastSuccessfulSyncAt = plan.generatedAt;
  settings.lastDeepMaintenanceAt = plan.generatedAt;
  await writeAtomic(configPath, `${JSON.stringify(settings, null, 2)}\n`);
}

async function validateFilesystem(vault: string, plan: SyncPlan, settings: ContentIndexSettings): Promise<void> {
  const documents = new Map<string, string>();
  for (const indexPath of plan.topology.nodes.keys()) {
    documents.set(indexPath, await fs.readFile(vaultFile(vault, indexPath), "utf8"));
  }
  const records = new Map(Object.entries(plan.nextState.notes));
  const sourcePaths = new Set([...records].filter(([, record]) => record.fileStatus === "present").map(([notePath]) => notePath));
  const result = validateIndexDocuments({ sourceNotePaths: sourcePaths, records, topology: plan.topology, indexDocuments: documents, settings });
  if (validationFailureCount(result) > 0) throw new Error(`Written vault validation failed: ${JSON.stringify(result)}`);
}

async function applyPlan(vault: string, plan: SyncPlan, settings: ContentIndexSettings, configPath: string): Promise<string> {
  if (validationFailureCount(plan.validation) > 0) throw new Error("Migration target has validation failures.");
  if (plan.blockedDeletions.length > 0) throw new Error("Migration has blocked deletions.");
  if (plan.blockedChanges.length > 0) throw new Error("Migration has blocked index rewrites.");
  const backupPath = await backupMigration(vault, plan);
  const transactionPath = path.join(vault, ".obsidian", "plugins", "content-index-sync", "runtime", "transactions", `cli-migration-${timestamp()}.json`);
  const deletionOperations = [];
  for (const indexPath of plan.deletions) {
    const beforeText = await fs.readFile(vaultFile(vault, indexPath), "utf8");
    deletionOperations.push({
      path: indexPath,
      kind: "delete" as const,
      beforeText,
      afterText: null,
      beforeHash: sha256(beforeText),
      afterHash: null
    });
  }
  const transaction: TransactionRecord = {
    id: path.basename(transactionPath, ".json"),
    status: "prepared",
    createdAt: new Date().toISOString(),
    operations: [
      ...plan.writes.map((write) => ({ path: write.path, kind: write.beforeText === null ? "create" as const : "update" as const, beforeText: write.beforeText, afterText: write.afterText, beforeHash: write.beforeText === null ? null : sha256(write.beforeText), afterHash: sha256(write.afterText) })),
      ...deletionOperations
    ]
  };
  const trashRoot = path.join(vault, ".trash", "content-index-sync-v2-migration", transaction.id);
  await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
  try {
    transaction.status = "writing";
    await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
    for (const write of plan.writes) {
      const target = vaultFile(vault, write.path);
      let current: string | null = null;
      try { current = await fs.readFile(target, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (current !== write.beforeText) throw new Error(`Write precondition failed: ${write.path}`);
      await writeAtomic(target, write.afterText);
    }
    await validateFilesystem(vault, plan, settings);
    for (const indexPath of plan.deletions) {
      const source = vaultFile(vault, indexPath);
      const target = path.join(trashRoot, ...indexPath.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(source, target);
    }
    await validateFilesystem(vault, plan, settings);
    await saveRuntime(vault, plan, settings, configPath);
    transaction.status = "committed";
    await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
    return backupPath;
  } catch (error) {
    transaction.status = "rolling_back";
    transaction.error = error instanceof Error ? error.stack ?? error.message : String(error);
    await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
    try {
      await restoreMigration(vault, backupPath, plan, trashRoot);
      transaction.status = "rolled_back";
      await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
      throw new Error(`Migration failed and was rolled back automatically. Cause: ${String(error)}`);
    } catch (rollbackError) {
      if (rollbackError instanceof Error && rollbackError.message.startsWith("Migration failed and was rolled back automatically.")) throw rollbackError;
      transaction.status = "failed";
      transaction.error = `${transaction.error ?? ""}\nRollback failed: ${String(rollbackError)}`.trim();
      await writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
      throw new Error(`Migration failed and automatic rollback also failed. Restore from ${backupPath}. Cause: ${String(error)}`);
    }
  }
}

async function validateCurrentV2(vault: string): Promise<Record<string, unknown>> {
  const pluginPath = path.join(vault, ".obsidian", "plugins", "content-index-sync");
  const settings = loadContentIndexSettings(await readJson<unknown>(path.join(pluginPath, "data.json")));
  const state = await readJson<RuntimeState>(path.join(pluginPath, "runtime", "state-v2.json"));
  if (!state) throw new Error("state-v2.json is missing");
  const snapshot = await scanVault(vault, settings);
  const plan = buildSyncPlan({ mode: "full", now: state.generatedAt, scannedNotes: snapshot.notes, existingIndexes: snapshot.indexes, previousState: state, settings, externalIndexReferences: externalIndexReferences(snapshot) });
  const documents = new Map([...snapshot.indexes].filter(([indexPath]) => plan.topology.nodes.has(indexPath)));
  const result = validateIndexDocuments({ sourceNotePaths: new Set(snapshot.notes.map((note) => note.path)), records: new Map(Object.entries(plan.nextState.notes)), topology: plan.topology, indexDocuments: documents, settings });
  return {
    ...result,
    validationFailures: validationFailureCount(result),
    pendingWrites: plan.writes.length,
    pendingWritePaths: plan.writes.map((write) => write.path),
    pendingDeletions: plan.deletions.length,
    pendingDeletionPaths: plan.deletions
  };
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.command === "validate") {
    const result = await validateCurrentV2(args.vault);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = Number(result.validationFailures ?? 1) === 0 && Number(result.pendingWrites ?? 1) === 0 && Number(result.pendingDeletions ?? 1) === 0 ? 0 : 1;
    return;
  }
  const { plan, settings, configPath } = await buildMigrationPlan(args.vault);
  process.stdout.write(`${JSON.stringify({
    summary: summary(plan),
    newFiles: plan.newFiles,
    overlongIndexes: plan.topology.overlongIndexes,
    blockedDeletions: plan.blockedDeletions,
    blockedChanges: plan.blockedChanges,
    validation: plan.validation
  }, null, 2)}\n`);
  if (args.command === "preview") {
    process.exitCode = validationFailureCount(plan.validation) === 0
      && plan.blockedDeletions.length === 0
      && plan.blockedChanges.length === 0 ? 0 : 1;
    return;
  }
  const backupPath = await applyPlan(args.vault, plan, settings, configPath);
  process.stdout.write(`${JSON.stringify({ applied: true, backupPath }, null, 2)}\n`);
}

await main();
