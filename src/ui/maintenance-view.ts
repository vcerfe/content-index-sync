import { ItemView, Modal, Notice, type App, type WorkspaceLeaf } from "obsidian";
import type { SyncTask } from "../domain/model";
import type { ContentIndexPluginApi } from "./api";

export const MAINTENANCE_VIEW_TYPE = "content-index-sync-maintenance-v2";

interface TaskPayload {
  generated_at?: string;
  task_count?: number;
  tasks?: SyncTask[];
}

const STATUS_LABELS: Record<string, string> = {
  todo: "待补摘要",
  review: "摘要复核",
  missing: "缺失确认",
  moved: "移动确认",
  private: "私密占位",
  overlong: "长索引",
  blocked_delete: "删除受阻",
  blocked_change: "改写受阻"
};

const STRUCTURAL_STATUSES = new Set(["overlong", "blocked_delete", "blocked_change"]);
const SUMMARY_STATUSES = new Set(["todo", "review"]);

class ConfirmDeletionModal extends Modal {
  constructor(app: App, private readonly path: string, private readonly confirm: () => Promise<void>) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText("确认清理缺失记录");
    this.contentEl.createEl("p", { text: "此操作只会从内容索引和插件状态中清理记录，不会删除任何仍存在的源文件。" });
    this.contentEl.createEl("div", { text: this.path, cls: "content-index-sync-confirm-path" });
    const actions = this.contentEl.createDiv({ cls: "content-index-sync-modal-actions" });
    actions.createEl("button", { text: "取消" }).onclick = () => this.close();
    actions.createEl("button", { text: "确认已删除", cls: "mod-warning" }).onclick = async () => {
      this.close();
      await this.confirm();
    };
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class MaintenanceView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: ContentIndexPluginApi) {
    super(leaf);
  }

  override getViewType(): string {
    return MAINTENANCE_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "内容索引整理中心";
  }

  override getIcon(): string {
    return "list-checks";
  }

  override async onOpen(): Promise<void> {
    await this.render();
  }

  async render(): Promise<void> {
    const content = this.containerEl.children[1];
    if (!(content instanceof HTMLElement)) return;
    content.empty();
    content.addClass("content-index-sync-maintenance");
    content.createEl("h2", { text: "内容索引整理中心" });

    const raw = await this.plugin.runtime.readRuntimeText("tasks.json");
    const payload = this.parsePayload(raw);
    const tasks = payload.tasks ?? [];
    const summaryCount = tasks.filter((task) => SUMMARY_STATUSES.has(task.status)).length;
    const attentionCount = tasks.filter((task) => !SUMMARY_STATUSES.has(task.status) && !STRUCTURAL_STATUSES.has(task.status)).length;
    const structuralCount = tasks.filter((task) => STRUCTURAL_STATUSES.has(task.status)).length;

    const status = content.createDiv({ cls: "content-index-sync-status-card" });
    this.renderMetric(status, "待整理", summaryCount);
    this.renderMetric(status, "待确认", attentionCount);
    this.renderMetric(status, "结构提示", structuralCount);
    status.createEl("div", {
      text: `最近同步 ${this.displayTime(this.plugin.settings.lastSuccessfulSyncAt)} · 完整维护 ${this.displayTime(this.plugin.settings.lastDeepMaintenanceAt)}`,
      cls: "content-index-sync-status-time"
    });

    const toolbar = content.createDiv({ cls: "content-index-sync-toolbar" });
    const continueButton = toolbar.createEl("button", {
      text: this.plugin.settings.lastMaintenanceTaskKey ? "继续上次整理" : "开始整理",
      cls: "mod-cta"
    });
    continueButton.disabled = summaryCount === 0;
    continueButton.onclick = () => void this.plugin.continueMaintenanceTask();
    toolbar.createEl("button", { text: "快速同步" }).onclick = () => void this.plugin.runSync("incremental");
    toolbar.createEl("button", { text: "预览完整维护" }).onclick = () => void this.plugin.previewFullMaintenance();
    toolbar.createEl("button", { text: "立即完整维护" }).onclick = () => void this.plugin.runSync("full");

    if (!raw) {
      content.createEl("p", { text: "尚未生成整理任务。完成一次同步后，这里会显示需要人工处理的内容。", cls: "content-index-sync-empty" });
      return;
    }
    content.createEl("p", {
      text: `共 ${payload.task_count ?? tasks.length} 项，生成于 ${this.displayTime(payload.generated_at ?? null)}`,
      cls: "content-index-sync-task-summary"
    });
    if (tasks.length === 0) {
      content.createEl("p", { text: "当前没有待处理事项，内容索引处于已整理状态。", cls: "content-index-sync-empty" });
      return;
    }

    const filters = content.createDiv({ cls: "content-index-sync-filters" });
    const search = filters.createEl("input", { type: "search", placeholder: "搜索标题或路径" });
    search.setAttr("aria-label", "搜索整理任务");
    const statusFilter = filters.createEl("select");
    statusFilter.setAttr("aria-label", "筛选整理任务状态");
    const filterOptions: Array<[string, string]> = [
      ["all", "全部状态"],
      ["summary", "待整理摘要"],
      ["attention", "待人工确认"],
      ["structural", "结构提示"],
      ...Object.entries(STATUS_LABELS)
    ];
    for (const [value, label] of filterOptions) {
      const option = statusFilter.createEl("option", { text: label });
      option.value = value;
    }
    const expand = filters.createEl("button", { text: "全部展开" });
    const collapse = filters.createEl("button", { text: "全部收起" });
    const list = content.createDiv({ cls: "content-index-sync-task-list" });

    const rerender = (): void => {
      const query = search.value.trim().toLocaleLowerCase("zh-CN");
      const filtered = tasks.filter((task) => this.matchesFilter(task, statusFilter.value, query));
      this.renderGroups(list, filtered);
    };
    search.addEventListener("input", rerender);
    statusFilter.addEventListener("change", rerender);
    expand.onclick = () => list.querySelectorAll("details").forEach((details) => details.setAttr("open", ""));
    collapse.onclick = () => list.querySelectorAll("details").forEach((details) => details.removeAttribute("open"));
    rerender();
  }

  private parsePayload(raw: string | null): TaskPayload {
    if (!raw) return { tasks: [] };
    try {
      return JSON.parse(raw) as TaskPayload;
    } catch (error) {
      new Notice(`任务文件无法解析：${String(error)}`);
      return { tasks: [] };
    }
  }

  private renderMetric(container: HTMLElement, label: string, value: number): void {
    const metric = container.createDiv({ cls: "content-index-sync-status-metric" });
    metric.createEl("strong", { text: String(value) });
    metric.createEl("span", { text: label });
  }

  private displayTime(value: string | null): string {
    if (!value) return "尚未完成";
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? value : date.toLocaleString("zh-CN", { hour12: false });
  }

  private matchesFilter(task: SyncTask, filter: string, query: string): boolean {
    const statusMatches = filter === "all"
      || filter === task.status
      || filter === "summary" && SUMMARY_STATUSES.has(task.status)
      || filter === "structural" && STRUCTURAL_STATUSES.has(task.status)
      || filter === "attention" && !SUMMARY_STATUSES.has(task.status) && !STRUCTURAL_STATUSES.has(task.status);
    if (!statusMatches) return false;
    if (!query) return true;
    return [task.title, task.sourceNote, task.ownerIndex, task.indexPath, task.actionHint]
      .filter((value): value is string => Boolean(value))
      .some((value) => value.toLocaleLowerCase("zh-CN").includes(query));
  }

  private renderGroups(container: HTMLElement, tasks: SyncTask[]): void {
    container.empty();
    if (tasks.length === 0) {
      container.createEl("p", { text: "没有符合当前筛选条件的任务。", cls: "content-index-sync-empty" });
      return;
    }
    const groups = new Map<string, SyncTask[]>();
    for (const task of tasks) {
      const path = task.ownerIndex ?? task.indexPath ?? "未归属索引";
      const values = groups.get(path) ?? [];
      values.push(task);
      groups.set(path, values);
    }
    const ordered = [...groups].sort(([left], [right]) => left.localeCompare(right, "zh-CN", { numeric: true }));
    for (const [indexPath, group] of ordered) {
      const details = container.createEl("details", { cls: "content-index-sync-index-group" });
      if (group.some((task) => task.key === this.plugin.settings.lastMaintenanceTaskKey) || ordered.length <= 4) details.open = true;
      const summary = details.createEl("summary");
      summary.createEl("span", { text: indexPath, cls: "content-index-sync-group-title" });
      summary.createEl("span", { text: String(group.length), cls: "content-index-sync-group-count" });
      const groupActions = details.createDiv({ cls: "content-index-sync-group-actions" });
      if (indexPath !== "未归属索引") {
        groupActions.createEl("button", { text: "打开此索引" }).onclick = () => void this.plugin.openVaultFile(indexPath);
      }
      for (const task of group) this.renderTask(details, task);
    }
  }

  private renderTask(container: HTMLElement, task: SyncTask): void {
    const isCurrent = task.key === this.plugin.settings.lastMaintenanceTaskKey;
    const row = container.createDiv({ cls: `content-index-sync-task${isCurrent ? " is-current" : ""}` });
    const heading = row.createDiv({ cls: "content-index-sync-task-heading" });
    heading.createEl("span", { text: STATUS_LABELS[task.status] ?? task.status, cls: `content-index-sync-badge status-${task.status}` });
    heading.createEl("span", { text: task.title, cls: "content-index-sync-task-title" });
    if (isCurrent) heading.createEl("span", { text: "上次整理", cls: "content-index-sync-current-label" });
    row.createEl("div", { text: task.sourceNote ?? task.indexPath ?? task.ownerIndex ?? "", cls: "content-index-sync-task-path" });
    row.createEl("div", { text: task.actionHint, cls: "content-index-sync-task-hint" });
    const actions = row.createDiv({ cls: "content-index-sync-task-actions" });
    if (task.sourceNote && task.ownerIndex && task.status !== "missing") {
      actions.createEl("button", { text: "并排整理", cls: "mod-cta" }).onclick = () => void this.plugin.openMaintenanceTask(task);
      actions.createEl("button", { text: "只看笔记" }).onclick = () => void this.plugin.openVaultFile(task.sourceNote!);
    }
    const indexPath = task.ownerIndex ?? task.indexPath;
    if (indexPath) actions.createEl("button", { text: "只看索引" }).onclick = () => void this.plugin.openVaultFile(indexPath);
    if (task.status === "missing" && task.sourceNote) {
      actions.createEl("button", { text: "确认已删除", cls: "mod-warning" }).onclick = () => {
        new ConfirmDeletionModal(this.app, task.sourceNote!, async () => {
          await this.plugin.runSync("full", new Set([task.sourceNote!]));
        }).open();
      };
    }
  }
}
