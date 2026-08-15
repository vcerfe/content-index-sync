import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { App, FileSystemAdapter, PluginManifest } from "obsidian";
import type { RuntimeState, SyncPlan, TransactionRecord } from "../domain/model";

export interface LegacyRuntimeState {
  version?: number;
  files?: Record<string, Record<string, unknown>>;
}

export class RuntimeRepository {
  private readonly runtimePath: string;

  constructor(app: App, manifest: PluginManifest) {
    const adapter = app.vault.adapter as Partial<FileSystemAdapter>;
    if (typeof adapter.getBasePath !== "function") {
      throw new Error("Content Index Sync 2.0 requires Obsidian's desktop file-system adapter.");
    }
    this.runtimePath = path.join(
      adapter.getBasePath(),
      app.vault.configDir,
      "plugins",
      manifest.id,
      "runtime"
    );
  }

  getRuntimePath(): string {
    return this.runtimePath;
  }

  async ensureDirectories(): Promise<void> {
    await Promise.all([
      fs.mkdir(this.runtimePath, { recursive: true }),
      fs.mkdir(path.join(this.runtimePath, "transactions"), { recursive: true }),
      fs.mkdir(path.join(this.runtimePath, "backups"), { recursive: true })
    ]);
  }

  private async readJson<T>(name: string): Promise<T | null> {
    try {
      const text = await fs.readFile(path.join(this.runtimePath, name), "utf8");
      return JSON.parse(text) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async readRuntimeText(name: string): Promise<string | null> {
    try {
      return await fs.readFile(path.join(this.runtimePath, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async writeAtomic(name: string, value: string): Promise<void> {
    await this.ensureDirectories();
    const target = path.join(this.runtimePath, name);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(temporary, value, "utf8");
    await fs.rename(temporary, target);
  }

  async loadState(): Promise<RuntimeState | null> {
    const state = await this.readJson<RuntimeState>("state-v2.json");
    return state?.schemaVersion === 2 ? state : null;
  }

  async loadLegacyState(): Promise<LegacyRuntimeState | null> {
    return this.readJson<LegacyRuntimeState>("state.json");
  }

  async saveState(state: RuntimeState): Promise<void> {
    await this.writeAtomic("state-v2.json", `${JSON.stringify(state, null, 2)}\n`);
  }

  async saveTasks(plan: SyncPlan): Promise<void> {
    const payload = {
      schema_version: 2,
      generated_at: plan.generatedAt,
      task_count: plan.tasks.length,
      tasks: plan.tasks
    };
    await this.writeAtomic("tasks.json", `${JSON.stringify(payload, null, 2)}\n`);
    const lines = ["# 内容索引待整理清单", "", `生成时间：${plan.generatedAt}`, ""];
    if (plan.tasks.length === 0) lines.push("当前没有待整理条目。");
    else {
      for (const task of plan.tasks) {
        const target = task.sourceNote ?? task.indexPath ?? task.ownerIndex ?? "未知路径";
        lines.push(`- ${task.status}｜\`${target}\`｜${task.actionHint}`);
      }
    }
    await this.writeAtomic("TODO.md", `${lines.join("\n").trimEnd()}\n`);
  }

  async appendLog(event: Record<string, unknown>): Promise<void> {
    await this.ensureDirectories();
    await fs.appendFile(
      path.join(this.runtimePath, "content-index-sync.log"),
      `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`,
      "utf8"
    );
  }

  async saveTransaction(transaction: TransactionRecord): Promise<void> {
    await this.writeAtomic(`transactions/${transaction.id}.json`, `${JSON.stringify(transaction, null, 2)}\n`);
  }

  async loadIncompleteTransactions(): Promise<TransactionRecord[]> {
    await this.ensureDirectories();
    const directory = path.join(this.runtimePath, "transactions");
    const names = await fs.readdir(directory);
    const transactions: TransactionRecord[] = [];
    for (const name of names.filter((value) => value.endsWith(".json"))) {
      const value = await this.readJson<TransactionRecord>(`transactions/${name}`);
      if (value && ["prepared", "writing", "written", "rolling_back"].includes(value.status)) transactions.push(value);
    }
    return transactions.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async supersedeFailedTransactions(validationTime: string): Promise<number> {
    await this.ensureDirectories();
    const directory = path.join(this.runtimePath, "transactions");
    const names = await fs.readdir(directory);
    let count = 0;
    for (const name of names.filter((value) => value.endsWith(".json"))) {
      const value = await this.readJson<TransactionRecord>(`transactions/${name}`);
      if (!value || value.status !== "failed") continue;
      value.status = "superseded";
      value.resolution = `A later complete index validation succeeded at ${validationTime}; the conflicting rollback was not retried.`;
      await this.saveTransaction(value);
      count += 1;
    }
    return count;
  }
}
