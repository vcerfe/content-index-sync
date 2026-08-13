import { ItemView, Notice, type WorkspaceLeaf } from "obsidian";
import type { SyncTask } from "../domain/model";
import type { ContentIndexPluginApi } from "./api";

export const MAINTENANCE_VIEW_TYPE = "content-index-sync-maintenance-v2";

interface TaskPayload {
  generated_at?: string;
  task_count?: number;
  tasks?: SyncTask[];
}

export class MaintenanceView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: ContentIndexPluginApi) {
    super(leaf);
  }

  override getViewType(): string {
    return MAINTENANCE_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "内容索引维护中心";
  }

  override getIcon(): string {
    return "layout-dashboard";
  }

  override async onOpen(): Promise<void> {
    await this.render();
  }

  async render(): Promise<void> {
    const content = this.containerEl.children[1];
    if (!(content instanceof HTMLElement)) return;
    content.empty();
    content.createEl("h2", { text: "内容索引维护中心" });
    const status = content.createDiv({ cls: "content-index-sync-status-card" });
    status.createEl("div", { text: this.plugin.settings.migrationCompleted ? "索引架构：2.0" : "索引架构：等待迁移" });
    status.createEl("div", { text: `最近同步：${this.plugin.settings.lastSuccessfulSyncAt ?? "尚未完成"}` });
    status.createEl("div", { text: `最近完整维护：${this.plugin.settings.lastDeepMaintenanceAt ?? "尚未完成"}` });

    const toolbar = content.createDiv({ cls: "content-index-sync-toolbar" });
    toolbar.createEl("button", { text: "快速同步" }).onclick = () => void this.plugin.runSync("incremental");
    toolbar.createEl("button", { text: "预览完整维护" }).onclick = () => void this.plugin.previewFullMaintenance();
    toolbar.createEl("button", { text: "立即完整维护", cls: "mod-cta" }).onclick = () => void this.plugin.runSync("full");

    const raw = await this.plugin.runtime.readRuntimeText("tasks.json");
    if (!raw) {
      content.createEl("p", { text: "尚未生成维护任务。完成一次同步后，这里会显示需要人工判断的事项。" });
      return;
    }
    let payload: TaskPayload;
    try {
      payload = JSON.parse(raw) as TaskPayload;
    } catch (error) {
      new Notice(`任务文件无法解析：${String(error)}`);
      return;
    }
    content.createEl("p", { text: `待处理 ${payload.task_count ?? payload.tasks?.length ?? 0} 项；生成时间：${payload.generated_at ?? "未知"}` });
    const groups = new Map<string, SyncTask[]>();
    for (const task of payload.tasks ?? []) {
      const values = groups.get(task.status) ?? [];
      values.push(task);
      groups.set(task.status, values);
    }
    const labels: Record<string, string> = {
      todo: "待补充摘要",
      review: "摘要待复核",
      missing: "缺失待确认",
      moved: "移动待确认",
      private: "私密占位",
      overlong: "长索引",
      blocked_delete: "删除受阻",
      blocked_change: "改写受阻"
    };
    for (const [statusName, tasks] of groups) {
      const details = content.createEl("details", { cls: "content-index-sync-index-group" });
      details.createEl("summary", { text: `${labels[statusName] ?? statusName}（${tasks.length}）` });
      for (const task of tasks) this.renderTask(details, task);
    }
  }

  private renderTask(container: HTMLElement, task: SyncTask): void {
    const row = container.createDiv({ cls: "content-index-sync-task" });
    row.createEl("div", { text: task.title, cls: "content-index-sync-task-title" });
    row.createEl("div", { text: task.sourceNote ?? task.indexPath ?? task.ownerIndex ?? "", cls: "content-index-sync-task-path" });
    row.createEl("div", { text: task.actionHint, cls: "content-index-sync-task-hint" });
    const actions = row.createDiv({ cls: "content-index-sync-task-actions" });
    if (task.sourceNote) actions.createEl("button", { text: "打开笔记" }).onclick = () => void this.plugin.openVaultFile(task.sourceNote!);
    if (task.ownerIndex) actions.createEl("button", { text: "打开索引" }).onclick = () => void this.plugin.openVaultFile(task.ownerIndex!);
    if (task.indexPath && !task.ownerIndex) actions.createEl("button", { text: "打开索引" }).onclick = () => void this.plugin.openVaultFile(task.indexPath!);
    if (task.status === "missing" && task.sourceNote) {
      actions.createEl("button", { text: "确认已删除", cls: "mod-warning" }).onclick = async () => {
        await this.plugin.runSync("full", new Set([task.sourceNote!]));
      };
    }
  }
}
