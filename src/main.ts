import { MarkdownView, Notice, Plugin, TFolder, type Menu, type TAbstractFile, type WorkspaceLeaf } from "obsidian";
import { EventScheduler } from "./application/event-scheduler";
import { deepMaintenanceDue, loadContentIndexSettings } from "./application/settings";
import { SyncCoordinator } from "./application/sync-coordinator";
import { TransactionService } from "./application/transaction-service";
import { INDEX_FILENAME, KNOWN_MARKERS } from "./domain/constants";
import type { ContentIndexSettings, SyncMode, SyncPlan, SyncTask } from "./domain/model";
import { normalizeMarkerColor } from "./domain/summary-markers";
import { RuntimeRepository } from "./infrastructure/runtime-repository";
import { VaultScanner } from "./infrastructure/vault-scanner";
import type { ContentIndexPluginApi } from "./ui/api";
import { MAINTENANCE_VIEW_TYPE, MaintenanceView } from "./ui/maintenance-view";
import { PlanModal } from "./ui/plan-modal";
import { ContentIndexSettingTab } from "./ui/settings-tab";

export default class ContentIndexSyncPlugin extends Plugin implements ContentIndexPluginApi {
  override settings: ContentIndexSettings = loadContentIndexSettings(null);
  runtime!: RuntimeRepository;
  private coordinator!: SyncCoordinator;
  private transactions!: TransactionService;
  private scheduler!: EventScheduler;
  private statusBar!: HTMLElement;
  private deepMaintenanceTimer: number | null = null;
  private markerColorSyncTimer: number | null = null;
  private indexViewMeasureFrame: number | null = null;

  override async onload(): Promise<void> {
    this.settings = loadContentIndexSettings(await this.loadData());
    await this.saveData(this.settings);
    this.runtime = new RuntimeRepository(this.app, this.manifest);
    await this.runtime.ensureDirectories();
    const scanner = new VaultScanner(this.app);
    this.transactions = new TransactionService(this.app, this.runtime);
    this.coordinator = new SyncCoordinator(
      this.app,
      scanner,
      this.runtime,
      this.transactions,
      () => this.settings,
      async (settings) => {
        this.settings = settings;
        await this.saveSettings();
      }
    );
    this.scheduler = new EventScheduler(this.app, this.coordinator, () => this.settings, (error) => this.reportError(error));
    this.statusBar = this.addStatusBarItem();
    this.updateStatus("就绪");

    this.registerView(MAINTENANCE_VIEW_TYPE, (leaf) => new MaintenanceView(leaf, this));
    this.addRibbonIcon("refresh-cw", "同步内容索引", () => void this.runSync("incremental"));
    this.addRibbonIcon("book-open", "打开当前笔记的索引", () => void this.openCurrentFileIndex());
    const organizeRibbonButton = this.addRibbonIcon("list-checks", "打开内容索引整理中心", () => void this.openMaintenanceView());
    organizeRibbonButton.addClass("content-index-sync-organize-ribbon");
    this.registerCommands();
    this.addSettingTab(new ContentIndexSettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("create", (file) => this.scheduler.queueCreateOrDelete(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.scheduler.queueModify(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.scheduler.queueCreateOrDelete(file)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.scheduler.queueRename(file, oldPath)));
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => this.addFolderMenu(menu, file)));
    this.registerEvent(this.app.workspace.on("file-open", () => this.refreshIndexViewClasses()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.refreshIndexViewClasses()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.refreshIndexViewClasses()));
    this.registerEvent(this.app.workspace.on("css-change", () => this.refreshIndexViewClasses()));

    this.app.workspace.onLayoutReady(() => {
      this.refreshIndexViewClasses();
      void this.initializeAfterLayout();
    });
  }

  override onunload(): void {
    this.scheduler.dispose();
    if (this.deepMaintenanceTimer !== null) window.clearInterval(this.deepMaintenanceTimer);
    if (this.markerColorSyncTimer !== null) window.clearTimeout(this.markerColorSyncTimer);
    if (this.indexViewMeasureFrame !== null) window.cancelAnimationFrame(this.indexViewMeasureFrame);
    this.clearIndexViewClasses();
    this.app.workspace.detachLeavesOfType(MAINTENANCE_VIEW_TYPE);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async updateMarkerColor(value: string): Promise<void> {
    const markerColor = normalizeMarkerColor(value);
    if (markerColor === this.settings.markerColor) return;
    this.settings.markerColor = markerColor;
    await this.saveSettings();
    this.applyMarkerColorToOpenViews();
    this.scheduleMarkerColorSync();
  }

  async runSync(kind: "incremental" | "full" | "migration", confirmedDeletedPaths: ReadonlySet<string> = new Set()): Promise<SyncPlan | null> {
    if (!this.settings.migrationCompleted && kind !== "migration") {
      new Notice("请先预览并执行2.0索引迁移。", 7000);
      await this.previewMigration();
      return null;
    }
    const mode: SyncMode = kind === "full" ? "full" : kind;
    try {
      this.updateStatus(kind === "incremental" ? "快速同步中" : kind === "migration" ? "迁移中" : "完整维护中");
      const plan = await this.coordinator.run(mode, new Set(), new Map(), confirmedDeletedPaths);
      const supersededTransactions = await this.runtime.supersedeFailedTransactions(plan.generatedAt);
      this.updateStatus("成功");
      new Notice(`内容索引已完成：更新 ${plan.writes.length}，清理 ${plan.deletions.length}，待处理 ${plan.tasks.length}。`, 7000);
      if (supersededTransactions > 0) {
        new Notice(`当前索引已通过完整验证，并归档 ${supersededTransactions} 笔无法安全回滚的历史事务。`, 9000);
        await this.runtime.appendLog({ event: "failed_transactions_superseded", count: supersededTransactions, validationTime: plan.generatedAt });
      }
      await this.refreshMaintenanceView();
      return plan;
    } catch (error) {
      this.updateStatus("失败");
      this.reportError(error);
      return null;
    }
  }

  async previewFullMaintenance(): Promise<SyncPlan | null> {
    if (!this.settings.migrationCompleted) return this.previewMigration();
    try {
      const plan = await this.coordinator.preview("full");
      new PlanModal(this.app, "完整维护预览", plan, "应用完整维护", async () => {
        await this.runSync("full");
      }).open();
      return plan;
    } catch (error) {
      this.reportError(error);
      return null;
    }
  }

  async openVaultFile(path: string): Promise<void> {
    const file = this.app.vault.getFileByPath(path);
    if (!file) {
      new Notice(`找不到文件：${path}`, 7000);
      return;
    }
    const leaf = this.settings.fileOpenMode === "tab"
      ? this.app.workspace.getLeaf("tab")
      : this.settings.fileOpenMode === "split"
        ? this.app.workspace.getLeaf("split")
        : this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
  }

  async openMaintenanceTask(task: SyncTask): Promise<void> {
    const indexPath = task.ownerIndex ?? task.indexPath;
    const sourceFile = task.sourceNote ? this.app.vault.getFileByPath(task.sourceNote) : null;
    const indexFile = indexPath ? this.app.vault.getFileByPath(indexPath) : null;
    if (!sourceFile && !indexFile) {
      new Notice("该整理任务关联的文件已经不存在，请先运行快速同步。", 7000);
      return;
    }
    this.settings.lastMaintenanceTaskKey = task.key;
    await this.saveSettings();
    if (!sourceFile || !indexFile) {
      await this.openVaultFile(sourceFile?.path ?? indexFile!.path);
      await this.refreshMaintenanceView();
      return;
    }
    const sourceLeaf = this.findMarkdownLeaf(sourceFile.path) ?? this.app.workspace.getLeaf(false);
    await sourceLeaf.openFile(sourceFile);
    this.app.workspace.setActiveLeaf(sourceLeaf, { focus: false });
    const indexLeaf = this.findMarkdownLeaf(indexFile.path) ?? this.app.workspace.getLeaf("split", "vertical");
    await indexLeaf.openFile(indexFile);
    this.app.workspace.setActiveLeaf(sourceLeaf, { focus: true });
    await this.refreshMaintenanceView();
  }

  async continueMaintenanceTask(): Promise<void> {
    const raw = await this.runtime.readRuntimeText("tasks.json");
    if (!raw) {
      new Notice("尚未生成整理任务，请先运行快速同步。", 6000);
      return;
    }
    const payload = JSON.parse(raw) as { tasks?: SyncTask[] };
    const tasks = (payload.tasks ?? []).filter((task) => ["todo", "review"].includes(task.status));
    if (tasks.length === 0) {
      new Notice("目前没有待补充或待复核的摘要。", 5000);
      return;
    }
    const selected = tasks.find((task) => task.key === this.settings.lastMaintenanceTaskKey) ?? tasks[0];
    if (selected) await this.openMaintenanceTask(selected);
  }

  async openCurrentFileIndex(): Promise<void> {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      new Notice("请先打开一篇Markdown笔记。", 5000);
      return;
    }
    if (active.name === INDEX_FILENAME) return this.openVaultFile(active.path);
    const state = await this.runtime.loadState();
    const owner = state?.notes[active.path]?.ownerIndex;
    if (!owner) {
      new Notice("当前笔记尚未建立2.0索引归属。", 6000);
      return;
    }
    await this.openVaultFile(owner);
  }

  async refreshMaintenanceView(): Promise<void> {
    for (const leaf of this.app.workspace.getLeavesOfType(MAINTENANCE_VIEW_TYPE)) {
      if (leaf.view instanceof MaintenanceView) await leaf.view.render();
    }
  }

  private async initializeAfterLayout(): Promise<void> {
    try {
      const recovered = await this.transactions.recoverIncompleteTransactions();
      if (recovered > 0) new Notice(`已恢复 ${recovered} 个未完成的内容索引事务。`, 8000);
    } catch (error) {
      this.updateStatus("恢复失败");
      this.reportError(error);
      return;
    }
    if (!this.settings.migrationCompleted) {
      this.updateStatus("等待迁移");
      new Notice("Content Index Sync 2.0 已加载，请预览并执行索引迁移。", 9000);
      return;
    }
    if (deepMaintenanceDue(this.settings)) await this.runSync("full");
    else if (this.settings.automaticIncrementalSync) await this.runSync("incremental");
    this.deepMaintenanceTimer = window.setInterval(() => {
      if (deepMaintenanceDue(this.settings)) void this.runSync("full");
    }, 12 * 60 * 60 * 1000);
    this.registerInterval(this.deepMaintenanceTimer);
  }

  private async previewMigration(): Promise<SyncPlan | null> {
    try {
      const plan = await this.coordinator.preview("migration");
      new PlanModal(this.app, "2.0索引迁移预览", plan, "执行2.0迁移", async () => {
        await this.runSync("migration");
      }).open();
      return plan;
    } catch (error) {
      this.reportError(error);
      return null;
    }
  }

  private registerCommands(): void {
    this.addCommand({ id: "quick-sync", name: "快速同步", callback: () => void this.runSync("incremental") });
    this.addCommand({ id: "preview-full-maintenance", name: "预览完整维护", callback: () => void this.previewFullMaintenance() });
    this.addCommand({ id: "run-full-maintenance", name: "立即完整维护", callback: () => void this.runSync("full") });
    this.addCommand({ id: "open-maintenance-center", name: "打开内容索引整理中心", callback: () => void this.openMaintenanceView() });
    this.addCommand({ id: "continue-maintenance-task", name: "继续上次索引整理", callback: () => void this.continueMaintenanceTask() });
    this.addCommand({ id: "open-current-note-index", name: "打开当前笔记的索引", callback: () => void this.openCurrentFileIndex() });
  }

  private async openMaintenanceView(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(MAINTENANCE_VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) throw new Error("无法创建内容索引整理中心视图。");
      await leaf.setViewState({ type: MAINTENANCE_VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    await this.refreshMaintenanceView();
  }

  private findMarkdownLeaf(path: string): WorkspaceLeaf | null {
    return this.app.workspace.getLeavesOfType("markdown").find((leaf) => {
      return leaf.view instanceof MarkdownView && leaf.view.file?.path === path;
    }) ?? null;
  }

  private refreshIndexViewClasses(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      leaf.view.containerEl.classList.toggle(
        "content-index-sync-index-editor",
        leaf.view.file?.name === INDEX_FILENAME
      );
    }
    this.applyMarkerColorToOpenViews();
    this.requestIndexViewMeasurements();
  }

  private applyMarkerColorToOpenViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView) || leaf.view.file?.name !== INDEX_FILENAME) continue;
      leaf.view.containerEl.querySelectorAll("font").forEach((element) => {
        if (KNOWN_MARKERS.some((marker) => marker === element.textContent?.trim())) {
          (element as HTMLElement).style.color = this.settings.markerColor;
        }
      });
    }
  }

  private requestIndexViewMeasurements(): void {
    this.measureIndexViews();
    if (this.indexViewMeasureFrame !== null) window.cancelAnimationFrame(this.indexViewMeasureFrame);
    this.indexViewMeasureFrame = window.requestAnimationFrame(() => {
      this.indexViewMeasureFrame = null;
      this.measureIndexViews();
    });
  }

  private measureIndexViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView) || leaf.view.file?.name !== INDEX_FILENAME) continue;
      const editor = leaf.view.editor as unknown as { cm?: { requestMeasure(): void } };
      editor.cm?.requestMeasure();
    }
  }

  private scheduleMarkerColorSync(delay = 400): void {
    if (this.markerColorSyncTimer !== null) window.clearTimeout(this.markerColorSyncTimer);
    this.markerColorSyncTimer = window.setTimeout(() => {
      this.markerColorSyncTimer = null;
      if (!this.settings.migrationCompleted) return;
      if (this.coordinator.isRunning()) {
        this.scheduleMarkerColorSync(500);
        return;
      }
      void this.runSync("incremental");
    }, delay);
  }

  private clearIndexViewClasses(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView) {
        leaf.view.containerEl.classList.remove("content-index-sync-index-editor");
      }
    }
  }

  private addFolderMenu(menu: Menu, file: TAbstractFile): void {
    if (!(file instanceof TFolder) || !file.path) return;
    const fixed = this.settings.alwaysIndexFolders.includes(file.path);
    menu.addItem((item) => item
      .setTitle(fixed ? "恢复自动判断内容索引" : "始终保留此目录索引")
      .setIcon(fixed ? "pin-off" : "pin")
      .onClick(async () => {
        this.settings.alwaysIndexFolders = fixed
          ? this.settings.alwaysIndexFolders.filter((path) => path !== file.path)
          : [...this.settings.alwaysIndexFolders, file.path].sort();
        await this.saveSettings();
        await this.previewFullMaintenance();
      }));
  }

  private updateStatus(value: string): void {
    this.statusBar.setText(`内容索引：${value}`);
  }

  private reportError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    new Notice(`内容索引失败：${message}`, 12_000);
    void this.runtime.appendLog({ event: "ui_error", error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
}
