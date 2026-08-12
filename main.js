const { ItemView, Modal, Notice, Plugin, PluginSettingTab, Setting, TFolder } = require("obsidian");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const VIEW_TYPE_CONTENT_INDEX_TASKS = "content-index-sync-tasks";
const AUTO_CHECK_IGNORED_PARTS = new Set([
  ".git",
  ".obsidian",
  ".trash",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".cache",
  "dist",
  "build",
  "target"
]);
const AUTO_CHECK_IGNORED_ROOTS = new Set([
  "Private",
  "Assets",
  "Images",
  "Templates",
  "tests"
]);

const DEFAULT_SETTINGS = {
  pythonCommand: "python",
  scriptPath: ".obsidian/plugins/content-index-sync/engine/content_index.py",
  autoRunDaily: true,
  autoRunDelayMs: 8000,
  autoCheckIndexes: true,
  autoCheckDelayMs: 1500,
  autoCheckArgs: "sync --migrate --write --todo-report --only-if-index-candidate",
  dailyArgs: "sync --migrate --write --todo-report",
  manualArgs: "sync --migrate --write --todo-report",
  validateArgs: "validate",
  statePath: ".obsidian/plugins/content-index-sync/runtime/state.json",
  todoPath: ".obsidian/plugins/content-index-sync/runtime/TODO.md",
  tasksPath: ".obsidian/plugins/content-index-sync/runtime/tasks.json",
  logPath: ".obsidian/plugins/content-index-sync/runtime/obsidian-plugin.log",
  fileOpenMode: "replace",
  excludeFolders: [],
  pendingRenameEvents: [],
  lastAutoRunDate: "",
  lastRunAt: "",
  lastStatus: "not_run",
  lastOpenedTaskKey: "",
  lastOpenedTaskAt: ""
};

module.exports = class ContentIndexSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.isRunning = false;
    this.autoCheckTimer = null;
    this.autoCheckRerun = false;
    this.pendingAutoCheckPaths = new Set();
    this.statusBarItem = this.addStatusBarItem();
    this.updateStatusBar();

    this.registerView(VIEW_TYPE_CONTENT_INDEX_TASKS, (leaf) => new TaskDashboardView(leaf, this));

    this.addRibbonIcon("refresh-cw", "同步内容索引", () => this.runManualSync());
    this.addRibbonIcon("clipboard-list", "查看待整理索引", () => this.showTaskDashboard());
    this.addRibbonIcon("file-search", "整理下一个索引条目", () => this.openNextTask());
    this.addRibbonIcon("rotate-ccw", "重置索引整理位置", () => this.resetTaskCursor());
    this.addRibbonIcon("book-open", "打开当前笔记的内容索引", () => this.openCurrentFileIndex());
    this.addRibbonIcon("folder-sync", "同步当前文件夹索引", () => this.syncCurrentFolder());
    this.addRibbonIcon("shield-check", "验证内容索引", () => this.runValidation());
    this.addRibbonIcon("trash-2", "查看缺失索引项", () => this.confirmPruneMissing());
    this.addRibbonIcon("scroll-text", "打开内容索引日志", () => this.showLog());

    this.addCommand({
      id: "sync-content-index",
      name: "同步内容索引",
      callback: () => this.runManualSync()
    });
    this.addCommand({
      id: "sync-current-folder-content-index",
      name: "同步当前文件夹内容索引",
      callback: () => this.syncCurrentFolder()
    });
    this.addCommand({
      id: "validate-content-index",
      name: "验证内容索引",
      callback: () => this.runValidation()
    });
    this.addCommand({
      id: "show-content-index-tasks",
      name: "显示内容索引待整理面板",
      callback: () => this.showTaskDashboard()
    });
    this.addCommand({
      id: "open-next-content-index-task",
      name: "整理下一个内容索引条目",
      callback: () => this.openNextTask()
    });
    this.addCommand({
      id: "reset-content-index-task-cursor",
      name: "重置内容索引整理位置",
      callback: () => this.resetTaskCursor()
    });
    this.addCommand({
      id: "reset-all-content-index-summaries",
      name: "重置所有内容索引摘要",
      callback: () => this.confirmResetAllSummaries()
    });
    this.addCommand({
      id: "open-current-file-content-index",
      name: "打开当前笔记的内容索引",
      callback: () => this.openCurrentFileIndex()
    });
    this.addCommand({
      id: "show-content-index-todo",
      name: "显示内容索引待整理清单",
      callback: () => this.showTodoReport()
    });
    this.addCommand({
      id: "show-content-index-log",
      name: "打开内容索引日志",
      callback: () => this.showLog()
    });

    this.addSettingTab(new ContentIndexSyncSettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("create", (file) => {
      this.queueAutomaticIndexCheck(file.path);
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.queueAutomaticIndexCheck(file.path);
    }));
    this.registerEvent(this.app.vault.on("rename", async (file, oldPath) => {
      await this.recordRenameEvent(oldPath, file.path);
      this.queueAutomaticIndexCheck(oldPath);
      this.queueAutomaticIndexCheck(file.path);
    }));

    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(async () => {
        const ranDailySync = await this.maybeRunDailySync();
        if (!ranDailySync && this.settings.autoCheckIndexes) {
          await this.runAutomaticIndexCheck("启动时内容索引检查");
        }
      }, this.settings.autoRunDelayMs);
    });
  }

  onunload() {
    this.isRunning = false;
    if (this.autoCheckTimer !== null) {
      window.clearTimeout(this.autoCheckTimer);
      this.autoCheckTimer = null;
    }
    this.pendingAutoCheckPaths.clear();
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_CONTENT_INDEX_TASKS);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (migrateLegacySettings(this.settings)) {
      await this.saveData(this.settings);
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }

  getVaultPath() {
    const adapter = this.app.vault.adapter;
    if (!adapter || typeof adapter.getBasePath !== "function") {
      throw new Error("Content Index Sync 需要 Obsidian 桌面端文件系统适配器。");
    }
    return adapter.getBasePath();
  }

  async maybeRunDailySync() {
    if (!this.settings.autoRunDaily) {
      return false;
    }
    const today = localDateString();
    if (this.settings.lastAutoRunDate === today) {
      return false;
    }
    this.settings.lastAutoRunDate = today;
    await this.saveSettings();
    await this.runSyncWithExclusionCheck(this.settings.dailyArgs, {
      label: "每日内容索引同步",
      showSuccessModal: false,
      showFailureModal: true
    });
    return true;
  }

  queueAutomaticIndexCheck(filePath) {
    if (
      !this.settings.autoCheckIndexes
      || !isIndexRelevantMarkdownPath(filePath)
      || isPathExcluded(filePath, this.settings.excludeFolders)
    ) {
      return;
    }
    this.pendingAutoCheckPaths.add(normalizeVaultPath(filePath));
    if (this.isRunning) {
      this.autoCheckRerun = true;
      return;
    }
    this.scheduleAutomaticIndexCheck();
  }

  scheduleAutomaticIndexCheck() {
    if (this.autoCheckTimer !== null) {
      window.clearTimeout(this.autoCheckTimer);
    }
    this.autoCheckTimer = window.setTimeout(() => {
      this.autoCheckTimer = null;
      this.runAutomaticIndexCheck("自动内容索引检查");
    }, this.settings.autoCheckDelayMs);
  }

  async runAutomaticIndexCheck(label) {
    if (!this.settings.autoCheckIndexes) {
      return false;
    }
    if (this.isRunning) {
      this.autoCheckRerun = true;
      return false;
    }
    this.pendingAutoCheckPaths.clear();
    this.autoCheckRerun = false;
    return this.runSyncWithExclusionCheck(this.settings.autoCheckArgs, {
      label,
      showStartNotice: false,
      showSuccessNotice: false,
      showSuccessModal: false,
      showFailureModal: true
    });
  }

  async recordRenameEvent(oldPath, newPath) {
    const oldRel = normalizeVaultPath(oldPath);
    const newRel = normalizeVaultPath(newPath);
    if (
      !isIndexRelevantMarkdownPath(oldRel)
      || !isIndexRelevantMarkdownPath(newRel)
      || isPathExcluded(oldRel, this.settings.excludeFolders)
      || isPathExcluded(newRel, this.settings.excludeFolders)
    ) {
      return;
    }
    this.settings.pendingRenameEvents = appendPendingRenameEvent(
      this.settings.pendingRenameEvents,
      oldRel,
      newRel
    );
    await this.saveSettings();
  }

  pendingRenameEvents() {
    return normalizePendingRenameEvents(this.settings.pendingRenameEvents);
  }

  pendingRenameEventArgs(events) {
    return events.flatMap((event) => ["--rename-event", JSON.stringify(event)]);
  }

  clearCompletedRenameEvents(events) {
    const completed = new Set(events.map((event) => JSON.stringify(event)));
    this.settings.pendingRenameEvents = this.pendingRenameEvents().filter(
      (event) => !completed.has(JSON.stringify(event))
    );
  }

  async runManualSync() {
    await this.runSyncWithExclusionCheck(this.settings.manualArgs, {
      label: "内容索引同步",
      showSuccessModal: false,
      showFailureModal: true
    });
  }

  async runValidation() {
    await this.runScript(this.settings.validateArgs, {
      label: "内容索引验证",
      showSuccessModal: true,
      showFailureModal: true
    });
  }

  async syncCurrentFolder() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      new Notice("请先打开一篇 Markdown 笔记。", 5000);
      return;
    }
    const folder = parentPath(active.path);
    await this.syncFolder(folder, "当前文件夹内容索引同步");
  }

  async syncFolder(folder, label) {
    const args = folder
      ? `--scope ${quoteCommandArg(normalizeVaultPath(folder))} ${this.settings.manualArgs}`
      : this.settings.manualArgs;
    await this.runSyncWithExclusionCheck(args, {
      label,
      showSuccessModal: true,
      showFailureModal: true
    }, true);
  }

  confirmResetAllSummaries() {
    new ConfirmModal(
      this.app,
      "重置所有内容索引摘要",
      "将所有仍存在笔记的摘要重置为 INDEX_TODO，并将现有索引托管区块中的子索引介绍重置为 INDEX_TODO。INDEX_MISSING 条目保持不变。执行前会在 runtime/backups 中备份状态、任务清单和现有内容索引；不会创建或删除内容索引.md。",
      async () => {
        const ok = await this.runScript("reset-summaries --write", {
          label: "重置所有内容索引摘要",
          showSuccessModal: true,
          showFailureModal: true
        });
        if (ok) {
          this.showTaskDashboard();
        }
      },
      "确认重置"
    ).open();
  }

  async confirmPruneMissing() {
    new Notice("请在待整理面板中逐条或按缺失目录组确认删除。", 7000);
    this.showTaskDashboard();
  }

  async confirmMissingDeletedTask(task, dashboard) {
    if (!task || task.status !== "missing") {
      new Notice("只能确认移除 INDEX_MISSING 任务。", 5000);
      return;
    }
    const candidates = task.high_confidence_move_candidates || [];
    const candidateText = candidates.length
      ? `\n\n检测到高度可信的移动候选：\n${candidates.map((candidate) => `- ${candidate}`).join("\n")}\n\n如果这些候选就是同一篇笔记的新位置，请不要移除索引条目，先处理移动关系。`
      : "";
    new ConfirmModal(
      this.app,
      "确认源文件已删除",
      `将从以下内容索引中移除这一条缺失项：\n\n索引：${task.owner_index}\n缺失文件：${task.source_note}\n\n此操作只移除索引条目和运行时状态，不删除任何源文件。${candidateText}`,
      async () => {
        const command = `prune-missing --write --todo-report --path ${quoteCommandArg(task.source_note)}`;
        const ok = await this.runScript(command, {
          label: "移除单条缺失索引项",
          showSuccessModal: false,
          showFailureModal: true
        });
        if (ok && dashboard) {
          dashboard.close();
          this.showTaskDashboard();
        }
      }
    ).open();
  }

  async confirmMissingDirectoryDeletedTasks(tasks, dashboard) {
    const missingTasks = (tasks || []).filter((task) => task && task.status === "missing");
    if (!missingTasks.length) {
      new Notice("这一组没有可移除的 INDEX_MISSING 任务。", 5000);
      return;
    }
    const dirLabel = missingDirLabel(missingTasks[0]);
    const paths = missingTasks.map((task) => task.source_note);
    const withCandidates = missingTasks.filter((task) => (task.high_confidence_move_candidates || []).length);
    const candidatePreview = withCandidates
      .slice(0, 12)
      .map((task) => `- ${task.source_note} -> ${(task.high_confidence_move_candidates || []).join("，")}`)
      .join("\n");
    const candidateText = withCandidates.length
      ? `\n\n其中 ${withCandidates.length} 条存在高度可信的移动候选：\n${candidatePreview}${withCandidates.length > 12 ? `\n- ... 还有 ${withCandidates.length - 12} 条` : ""}\n\n如果这些候选就是同一批笔记的新位置，请不要确认整组已删除。`
      : "";
    const pathPreview = paths.slice(0, 20).map((rel) => `- ${rel}`).join("\n");
    new ConfirmModal(
      this.app,
      "确认缺失目录组已删除",
      `将从内容索引中移除整个缺失目录组：\n\n缺失目录：${dirLabel}\n缺失文件：${paths.length} 条\n\n${pathPreview}${paths.length > 20 ? `\n- ... 还有 ${paths.length - 20} 条` : ""}\n\n此操作只移除索引条目和运行时状态，不删除任何源文件。${candidateText}`,
      async () => {
        const pathArgs = paths.map((rel) => `--path ${quoteCommandArg(rel)}`).join(" ");
        const command = `prune-missing --write --todo-report ${pathArgs}`;
        const ok = await this.runScript(command, {
          label: "移除缺失目录组索引项",
          showSuccessModal: false,
          showFailureModal: true
        });
        if (ok && dashboard) {
          dashboard.close();
          this.showTaskDashboard();
        }
      }
    ).open();
  }

  excludedFolderArgs() {
    return normalizeExcludedFolders(this.settings.excludeFolders).flatMap((folder) => ["--exclude", folder]);
  }

  async getExclusionPreview() {
    const folders = normalizeExcludedFolders(this.settings.excludeFolders);
    if (!folders.length) {
      return { cleanup_required: false };
    }
    const vaultPath = this.getVaultPath();
    const args = [
      this.settings.scriptPath,
      ...this.excludedFolderArgs(),
      "preview-exclusions",
      "--json"
    ];
    const result = await spawnProcess(this.settings.pythonCommand, args, vaultPath);
    if (result.exitCode !== 0) {
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      throw new Error(output || `退出码：${result.exitCode}`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      throw new Error(`排除清理预览无法解析：${error.message}`);
    }
  }

  async runSyncWithExclusionCheck(argString, options, scoped = false) {
    let preview;
    try {
      preview = await this.getExclusionPreview();
    } catch (error) {
      new Notice(`${options.label}无法检查排除目录：${error.message}`, 10000);
      if (options.showFailureModal) {
        new OutputModal(this.app, `${options.label}失败`, String(error.stack || error)).open();
      }
      return false;
    }
    if (!preview.cleanup_required) {
      return this.runScript(argString, options);
    }
    if (scoped) {
      new Notice("\u6392\u9664\u76ee\u5f55\u4ecd\u6709\u5f85\u6e05\u7406\u7684\u5185\u5bb9\u7d22\u5f15\u3002\u8bf7\u4f7f\u7528\u201c\u540c\u6b65\u5185\u5bb9\u7d22\u5f15\u201d\u5b8c\u6210\u5168\u91cf\u6e05\u7406\u3002", 8000);
      return false;
    }
    new ExclusionCleanupModal(this.app, preview, async () => {
      await this.runScript(argString, options);
    }).open();
    return false;
  }

  async runScript(argString, options) {
    if (this.isRunning) {
      new Notice("内容索引任务正在运行。", 4000);
      return false;
    }

    let vaultPath;
    try {
      vaultPath = this.getVaultPath();
    } catch (error) {
      new Notice(error.message, 8000);
      return false;
    }

    const commandArgs = splitCommandLine(argString);
    const renameEvents = isFullSyncCommand(commandArgs) ? this.pendingRenameEvents() : [];
    const args = [
      this.settings.scriptPath,
      ...this.excludedFolderArgs(),
      ...this.pendingRenameEventArgs(renameEvents),
      ...commandArgs
    ];
    const commandText = `${this.settings.pythonCommand} ${args.join(" ")}`;
    const scriptPath = vaultRelToFsPath(vaultPath, this.settings.scriptPath);
    if (!fs.existsSync(scriptPath)) {
      const message = `找不到内容索引 engine：${this.settings.scriptPath}`;
      this.settings.lastRunAt = new Date().toISOString();
      this.settings.lastStatus = "failed";
      await this.saveSettings();
      appendLog(
        vaultPath,
        this.settings.logPath,
        commandText,
        { exitCode: "missing_script", stdout: "", stderr: message },
        message
      );
      new Notice(`${options.label}失败：${message}`, 10000);
      if (options.showFailureModal) {
        new OutputModal(this.app, `${options.label}失败`, message).open();
      }
      return false;
    }
    this.isRunning = true;
    this.settings.lastRunAt = new Date().toISOString();
    this.settings.lastStatus = "running";
    await this.saveSettings();
    this.updateStatusBar();
    if (options.showStartNotice !== false) {
      new Notice(`${options.label}开始。`, 3000);
    }
    let succeeded = false;

    try {
      const result = await spawnProcess(this.settings.pythonCommand, args, vaultPath);
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      appendLog(vaultPath, this.settings.logPath, commandText, result, output);

      if (result.exitCode === 0) {
        const counts = parseCounts(result.stdout);
        const detail = formatCounts(counts);
        this.settings.lastStatus = "ok";
        if (renameEvents.length) {
          this.clearCompletedRenameEvents(renameEvents);
        }
        await this.saveSettings();
        if (options.showSuccessNotice !== false) {
          new Notice(detail ? `${options.label}完成：${detail}` : `${options.label}完成。`, 7000);
        }
        if (options.showSuccessModal) {
          new OutputModal(this.app, options.label, output || "完成。").open();
        }
        succeeded = true;
      } else {
        this.settings.lastStatus = "failed";
        await this.saveSettings();
        new Notice(`${options.label}失败，已写入运行日志。`, 10000);
        if (options.showFailureModal) {
          new OutputModal(this.app, `${options.label}失败`, output || `退出码：${result.exitCode}`).open();
        }
      }
    } catch (error) {
      this.settings.lastStatus = "failed";
      await this.saveSettings();
      appendLog(vaultPath, this.settings.logPath, commandText, { exitCode: "spawn_error", stdout: "", stderr: String(error) }, String(error));
      new Notice(`${options.label}无法启动：${error.message}`, 10000);
      if (options.showFailureModal) {
        new OutputModal(this.app, `${options.label}无法启动`, String(error.stack || error)).open();
      }
    } finally {
      this.isRunning = false;
      this.updateStatusBar();
      if (this.settings.autoCheckIndexes && (this.autoCheckRerun || this.pendingAutoCheckPaths.size)) {
        this.scheduleAutomaticIndexCheck();
      }
    }
    return succeeded;
  }

  async showTaskDashboard() {
    const tasks = this.loadTasks();
    if (!tasks) {
      new Notice("待整理任务还没有生成。请先同步内容索引。", 6000);
      return;
    }
    await this.activateTaskDashboard(tasks);
  }

  async activateTaskDashboard(tasks) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CONTENT_INDEX_TASKS)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({
        type: VIEW_TYPE_CONTENT_INDEX_TASKS,
        active: true
      });
    }
    if (leaf.view && typeof leaf.view.setPayload === "function") {
      leaf.view.setPayload(tasks);
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  async openNextTask() {
    const payload = this.loadTasks();
    const tasks = payload ? payload.tasks || [] : [];
    if (!tasks.length) {
      new Notice("当前没有待整理索引任务。", 5000);
      return;
    }
    const index = nextTaskIndex(tasks, this.settings.lastOpenedTaskKey);
    await this.openTask(tasks[index]);
  }

  async openTask(task) {
    await this.rememberTask(task);
    if (task.source_exists) {
      await this.openVaultFile(task.source_note);
      new Notice(task.action_hint || "请整理该源笔记的索引条目。", 7000);
      return;
    }
    await this.openVaultFile(task.owner_index);
    new Notice(task.action_hint || "请确认该索引条目。", 7000);
  }

  async rememberTask(task) {
    const key = taskKey(task);
    if (!key) {
      return;
    }
    this.settings.lastOpenedTaskKey = key;
    this.settings.lastOpenedTaskAt = new Date().toISOString();
    await this.saveSettings();
  }

  async resetTaskCursor() {
    this.settings.lastOpenedTaskKey = "";
    this.settings.lastOpenedTaskAt = "";
    await this.saveSettings();
    new Notice("索引整理位置已重置；下次会从待整理清单第一项开始。", 6000);
  }

  async openCurrentFileIndex() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      new Notice("请先打开一篇 Markdown 笔记。", 5000);
      return;
    }
    if (active.name === "内容索引.md") {
      await this.openVaultFile(active.path);
      return;
    }
    const stateText = this.readVaultText(this.settings.statePath);
    if (stateText === null) {
      new Notice("内容索引状态还没有生成。请先同步内容索引。", 6000);
      return;
    }
    let state;
    try {
      state = JSON.parse(stateText);
    } catch (error) {
      new Notice(`内容索引状态无法解析：${error.message}`, 8000);
      return;
    }
    const record = state.files && state.files[active.path];
    const ownerIndex = record && record.owner_index;
    if (!ownerIndex) {
      new Notice("当前笔记还没有索引归属。请先同步内容索引。", 6000);
      return;
    }
    await this.openVaultFile(ownerIndex);
  }

  showTodoReport() {
    const text = this.readVaultText(this.settings.todoPath);
    if (text === null) {
      new Notice("待整理清单还没有生成。请先同步内容索引。", 6000);
      return;
    }
    new OutputModal(this.app, "内容索引待整理清单", text).open();
  }

  showLog() {
    const text = this.readVaultText(this.settings.logPath);
    if (text === null) {
      new Notice("运行日志还不存在。", 5000);
      return;
    }
    new OutputModal(this.app, "内容索引运行日志", tailLines(text, 200)).open();
  }

  loadTasks() {
    const text = this.readVaultText(this.settings.tasksPath);
    if (text === null) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      new Notice(`任务文件无法解析：${error.message}`, 8000);
      return null;
    }
  }

  readVaultText(relPath) {
    let vaultPath;
    try {
      vaultPath = this.getVaultPath();
    } catch (error) {
      new Notice(error.message, 8000);
      return null;
    }
    const fullPath = vaultRelToFsPath(vaultPath, relPath);
    if (!fs.existsSync(fullPath)) {
      return null;
    }
    return fs.readFileSync(fullPath, "utf8");
  }

  async openVaultFile(relPath, options) {
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!file) {
      new Notice(`找不到文件：${relPath}`, 7000);
      return;
    }
    const leaf = this.getLeafForOpenMode(resolveFileOpenMode(this.settings.fileOpenMode, options));
    await leaf.openFile(file);
  }

  getLeafForOpenMode(mode) {
    if (mode === "tab") {
      return this.app.workspace.getLeaf("tab");
    }
    if (mode === "split") {
      return this.app.workspace.getLeaf("split");
    }
    return this.app.workspace.getLeaf(false);
  }

  updateStatusBar() {
    if (!this.statusBarItem) {
      return;
    }
    const label = {
      not_run: "内容索引: 未运行",
      running: "内容索引: 运行中",
      ok: "内容索引: 正常",
      failed: "内容索引: 失败"
    }[this.settings.lastStatus] || "内容索引";
    this.statusBarItem.setText(label);
  }
};

class ContentIndexSyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Content Index Sync" });

    new Setting(containerEl)
      .setName("每日自动同步")
      .setDesc("Obsidian 每天首次打开后自动运行一次内容索引同步。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoRunDaily).onChange(async (value) => {
          this.plugin.settings.autoRunDaily = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("自动检查新增索引")
      .setDesc("启动时以及 Markdown 文件新增、删除或重命名后，自动重算稀疏索引拓扑并同步。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoCheckIndexes).onChange(async (value) => {
          this.plugin.settings.autoCheckIndexes = value;
          await this.plugin.saveSettings();
        })
      );

    const excludedFolders = normalizeExcludedFolders(this.plugin.settings.excludeFolders);
    containerEl.createEl("h3", { text: "\u5185\u5bb9\u7d22\u5f15\u6392\u9664" });
    new Setting(containerEl)
      .setName("\u6392\u9664\u6587\u4ef6\u5939")
      .setDesc("\u6240\u9009\u6587\u4ef6\u5939\u53ca\u5176\u5168\u90e8\u5b50\u6587\u4ef6\u5939\u4e0d\u53c2\u4e0e\u5185\u5bb9\u7d22\u5f15\u3002\u9996\u6b21\u540c\u6b65\u4f1a\u5217\u51fa\u5e76\u786e\u8ba4\u8981\u5220\u9664\u7684\u65e7\u7d22\u5f15\u548c\u7956\u5148\u5165\u53e3\u3002")
      .addButton((button) =>
        button.setButtonText("\u6dfb\u52a0\u6587\u4ef6\u5939").onClick(() => {
          new FolderPickerModal(this.app, async (folder) => {
            this.plugin.settings.excludeFolders = normalizeExcludedFolders([
              ...this.plugin.settings.excludeFolders,
              folder
            ]);
            await this.plugin.saveSettings();
            this.display();
          }).open();
        })
      );

    const excludedList = containerEl.createDiv({ cls: "content-index-sync-excluded-list" });
    if (!excludedFolders.length) {
      excludedList.createEl("div", {
        text: "\u672a\u6392\u9664\u4efb\u4f55\u6587\u4ef6\u5939\u3002",
        cls: "content-index-sync-excluded-empty"
      });
    }
    for (const folder of excludedFolders) {
      const item = excludedList.createDiv({ cls: "content-index-sync-excluded-item" });
      item.createEl("code", { text: folder, cls: "content-index-sync-excluded-path" });
      const remove = item.createEl("button", { text: "\u79fb\u9664", cls: "content-index-sync-excluded-remove" });
      remove.addClass("mod-warning");
      remove.onclick = async () => {
        this.plugin.settings.excludeFolders = this.plugin.settings.excludeFolders.filter(
          (value) => normalizeVaultPath(value) !== folder
        );
        await this.plugin.saveSettings();
        this.display();
      };
    }

    new Setting(containerEl)
      .setName("文件变化检查延迟")
      .setDesc("合并连续文件变化后再检查的毫秒数。")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.autoCheckDelayMs)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (!Number.isNaN(parsed) && parsed >= 0) {
            this.plugin.settings.autoCheckDelayMs = parsed;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("自动同步延迟")
      .setDesc("Obsidian 打开后延迟多少毫秒再运行。")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.autoRunDelayMs)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (!Number.isNaN(parsed) && parsed >= 0) {
            this.plugin.settings.autoRunDelayMs = parsed;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Python 命令")
      .setDesc("默认使用系统 python。")
      .addText((text) =>
        text.setValue(this.plugin.settings.pythonCommand).onChange(async (value) => {
          this.plugin.settings.pythonCommand = value.trim() || DEFAULT_SETTINGS.pythonCommand;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("索引 engine 路径")
      .setDesc("相对于 vault 根目录。")
      .addText((text) =>
        text.setValue(this.plugin.settings.scriptPath).onChange(async (value) => {
          this.plugin.settings.scriptPath = value.trim() || DEFAULT_SETTINGS.scriptPath;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("运行状态路径")
      .setDesc("相对于 vault 根目录，用于查询笔记实际所属索引。")
      .addText((text) =>
        text.setValue(this.plugin.settings.statePath).onChange(async (value) => {
          this.plugin.settings.statePath = value.trim() || DEFAULT_SETTINGS.statePath;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("手动同步参数")
      .setDesc("功能区按钮和命令面板使用这组参数。")
      .addTextArea((text) =>
        text.setValue(this.plugin.settings.manualArgs).onChange(async (value) => {
          this.plugin.settings.manualArgs = value.trim() || DEFAULT_SETTINGS.manualArgs;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("每日同步参数")
      .setDesc("每日首次打开 Obsidian 时使用这组参数。")
      .addTextArea((text) =>
        text.setValue(this.plugin.settings.dailyArgs).onChange(async (value) => {
          this.plugin.settings.dailyArgs = value.trim() || DEFAULT_SETTINGS.dailyArgs;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("自动检查参数")
      .setDesc("启动检查和文件变化检查使用这组参数；默认仅在需要新索引时写入。")
      .addTextArea((text) =>
        text.setValue(this.plugin.settings.autoCheckArgs).onChange(async (value) => {
          this.plugin.settings.autoCheckArgs = value.trim() || DEFAULT_SETTINGS.autoCheckArgs;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("文件打开方式")
      .setDesc("插件打开源笔记或内容索引时使用的标签页策略。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("replace", "覆盖当前标签页")
          .addOption("tab", "新标签页")
          .addOption("split", "右侧分屏")
          .setValue(normalizeFileOpenMode(this.plugin.settings.fileOpenMode))
          .onChange(async (value) => {
            this.plugin.settings.fileOpenMode = normalizeFileOpenMode(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("立即同步")
      .setDesc("运行手动同步参数。")
      .addButton((button) =>
        button.setButtonText("运行").setCta().onClick(() => this.plugin.runManualSync())
      );

    new Setting(containerEl)
      .setName("待整理面板")
      .setDesc("按所属内容索引文件夹折叠查看新增、变更、缺失和疑似移动的任务。")
      .addButton((button) =>
        button.setButtonText("打开").onClick(() => this.plugin.showTaskDashboard())
      );

    new Setting(containerEl)
      .setName("整理下一个")
      .setDesc("按最新优先的待整理清单和上次打开的位置继续跳转下一条任务。")
      .addButton((button) =>
        button.setButtonText("打开").onClick(() => this.plugin.openNextTask())
      );

    new Setting(containerEl)
      .setName("重置整理位置")
      .setDesc("清空上次跳转记忆，下次从待整理清单第一项开始。")
      .addButton((button) =>
        button.setButtonText("重置").onClick(() => this.plugin.resetTaskCursor())
      );

    new Setting(containerEl)
      .setName("验证索引")
      .setDesc("检查覆盖、重复和断链。")
      .addButton((button) =>
        button.setButtonText("验证").onClick(() => this.plugin.runValidation())
      );
  }
}

class TaskDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.payload = null;
  }

  getViewType() {
    return VIEW_TYPE_CONTENT_INDEX_TASKS;
  }

  getDisplayText() {
    return "内容索引待整理";
  }

  getIcon() {
    return "clipboard-list";
  }

  close() {
    this.leaf.detach();
  }

  setPayload(payload) {
    this.payload = payload;
    this.render();
  }

  onOpen() {
    this.render();
  }

  render() {
    const contentEl = this.containerEl.children[1];
    if (!contentEl) {
      return;
    }
    contentEl.empty();
    this.payload = this.payload || this.plugin.loadTasks();
    if (!this.payload) {
      contentEl.createEl("h2", { text: "内容索引待整理" });
      contentEl.createEl("p", { text: "待整理任务还没有生成。请先同步内容索引。" });
      return;
    }
    contentEl.createEl("h2", { text: "内容索引待整理" });
    contentEl.createEl("p", {
      text: `共 ${this.payload.task_count || 0} 项，生成时间：${this.payload.generated_at || "未知"}`
    });

    const toolbar = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    toolbar.createEl("button", { text: "同步" }).onclick = () => this.plugin.runManualSync();
    toolbar.createEl("button", { text: "整理下一个" }).onclick = () => this.plugin.openNextTask();
    toolbar.createEl("button", { text: "重置整理位置" }).onclick = () => this.plugin.resetTaskCursor();
    toolbar.createEl("button", { text: "验证" }).onclick = () => this.plugin.runValidation();
    toolbar.createEl("button", { text: "日志" }).onclick = () => this.plugin.showLog();

    const ownerGroups = groupTasksByOwnerIndex(this.payload.tasks || []);
    if (!ownerGroups.length) {
      contentEl.createEl("p", { text: "当前没有待整理索引任务。" });
      return;
    }

    const foldToolbar = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    const detailsList = [];
    foldToolbar.createEl("button", { text: "展开全部文件夹" }).onclick = () => {
      for (const details of detailsList) {
        details.open = true;
      }
    };
    foldToolbar.createEl("button", { text: "折叠全部文件夹" }).onclick = () => {
      for (const details of detailsList) {
        details.open = false;
      }
    };

    for (const group of ownerGroups) {
      const details = contentEl.createEl("details", { cls: "content-index-sync-index-group" });
      detailsList.push(details);

      const summary = details.createEl("summary", { cls: "content-index-sync-index-summary" });
      summary.createEl("span", { text: `${group.folderLabel} `, cls: "content-index-sync-index-folder" });
      summary.createEl("span", { text: `(${group.tasks.length}) `, cls: "content-index-sync-index-count" });
      summary.createEl("span", { text: statusCountsText(group.tasks), cls: "content-index-sync-index-statuses" });

      details.createEl("div", {
        text: `索引：${group.ownerIndex}`,
        cls: "content-index-sync-task-path"
      });

      const groupActions = details.createDiv({ cls: "content-index-sync-task-actions" });
      groupActions.createEl("button", { text: "打开索引" }).onclick = () => this.plugin.openVaultFile(group.ownerIndex);
      groupActions.createEl("button", { text: "同步此文件夹" }).onclick = () =>
        this.plugin.syncFolder(group.folder, "指定文件夹内容索引同步");

      const statusGroups = groupTasks(group.tasks);
      for (const status of ["todo", "review", "missing", "moved", "private"]) {
        const tasks = statusGroups[status] || [];
        if (!tasks.length) {
          continue;
        }
        details.createEl("h3", { text: `${statusLabel(status)}（${tasks.length}）` });
        if (status === "missing") {
          this.renderMissingGroups(details, tasks, detailsList);
          continue;
        }
        for (const task of tasks) {
          this.renderTaskRow(details, task, status);
        }
      }
    }
  }

  renderMissingGroups(container, tasks, detailsList) {
    for (const group of groupMissingTasksByDirectory(tasks)) {
      const details = container.createEl("details", { cls: "content-index-sync-missing-group" });
      detailsList.push(details);
      const summary = details.createEl("summary", { cls: "content-index-sync-index-summary" });
      summary.createEl("span", { text: `缺失目录：${group.dirLabel} `, cls: "content-index-sync-index-folder" });
      summary.createEl("span", { text: `(${group.tasks.length}) `, cls: "content-index-sync-index-count" });
      if (group.candidateCount) {
        summary.createEl("span", {
          text: `疑似移动 ${group.candidateCount}`,
          cls: "content-index-sync-index-statuses"
        });
      }

      details.createEl("div", {
        text: `该组按缺失文件原所属目录聚合，适合处理整个文件夹被删除或改名后的旧路径。`,
        cls: "content-index-sync-task-hint"
      });
      const actions = details.createDiv({ cls: "content-index-sync-task-actions" });
      actions.createEl("button", { text: "确认整组已删除" }).onclick = async () => {
        await this.plugin.confirmMissingDirectoryDeletedTasks(group.tasks, this);
      };

      for (const task of group.tasks) {
        this.renderTaskRow(details, task, "missing");
      }
    }
  }

  renderTaskRow(container, task, status) {
    const row = container.createDiv({ cls: `content-index-sync-task content-index-sync-task-${status}` });
    row.createEl("div", { text: task.title || task.source_note, cls: "content-index-sync-task-title" });
    row.createEl("div", {
      text: `源笔记：${task.source_note}`,
      cls: "content-index-sync-task-path"
    });
    row.createEl("div", {
      text: `应整理索引：${task.owner_index}${task.line_hint ? `:${task.line_hint}` : ""}`,
      cls: "content-index-sync-task-path"
    });
    if (task.task_sort_time) {
      row.createEl("div", {
        text: `待整理时间：${formatTaskTime(task.task_sort_time)}`,
        cls: "content-index-sync-task-path"
      });
    }
    const moveCandidates = task.high_confidence_move_candidates || [];
    if (status === "missing" && moveCandidates.length) {
      row.createEl("div", {
        text: `高度可信移动候选：${moveCandidates.join("，")}`,
        cls: "content-index-sync-task-hint"
      });
    }
    row.createEl("div", { text: task.action_hint || "", cls: "content-index-sync-task-hint" });
    const buttons = row.createDiv({ cls: "content-index-sync-task-actions" });
    if (task.source_exists) {
      buttons.createEl("button", { text: "源笔记" }).onclick = async () => {
        await this.plugin.rememberTask(task);
        await this.plugin.openVaultFile(task.source_note);
      };
    }
    buttons.createEl("button", { text: "索引" }).onclick = async () => {
      await this.plugin.rememberTask(task);
      await this.plugin.openVaultFile(task.owner_index);
    };
    if (status === "missing") {
      for (const candidate of moveCandidates.slice(0, 3)) {
        buttons.createEl("button", { text: "疑似目标" }).onclick = async () => {
          await this.plugin.rememberTask(task);
          await this.plugin.openVaultFile(candidate);
        };
      }
      buttons.createEl("button", { text: "确认已删除" }).onclick = async () => {
        await this.plugin.rememberTask(task);
        await this.plugin.confirmMissingDeletedTask(task, this);
      };
    }
  }
}

class OutputModal extends Modal {
  constructor(app, title, body) {
    super(app);
    this.title = title;
    this.body = body;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.title });
    const pre = contentEl.createEl("pre", { cls: "content-index-sync-output" });
    pre.setText(this.body);
  }
}

class ConfirmModal extends Modal {
  constructor(app, title, body, onConfirm, confirmText = "确认移除") {
    super(app);
    this.title = title;
    this.body = body;
    this.onConfirm = onConfirm;
    this.confirmText = confirmText;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.title });
    const bodyEl = contentEl.createEl(this.body.includes("\n") ? "pre" : "p");
    bodyEl.setText(this.body);
    if (bodyEl.tagName === "PRE") {
      bodyEl.addClass("content-index-sync-output");
    }
    const actions = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    actions.createEl("button", { text: "取消" }).onclick = () => this.close();
    const confirm = actions.createEl("button", { text: this.confirmText });
    confirm.addClass("mod-warning");
    confirm.onclick = async () => {
      this.close();
      await this.onConfirm();
    };
  }
}

class FolderPickerModal extends Modal {
  constructor(app, onSelect) {
    super(app);
    this.onSelect = onSelect;
    this.currentPath = "";
    this.query = "";
  }

  onOpen() {
    this.render();
  }

  getFolders() {
    return this.app.vault
      .getAllLoadedFiles()
      .filter((file) => file instanceof TFolder && file.path)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "\u9009\u62e9\u8981\u6392\u9664\u7684\u6587\u4ef6\u5939" });
    contentEl.createEl("p", { text: "\u9010\u7ea7\u8fdb\u5165\u6587\u4ef6\u5939\uff0c\u6216\u76f4\u63a5\u641c\u7d22\u540d\u79f0\u4e0e\u8def\u5f84\u3002\u4ed3\u5e93\u6839\u76ee\u5f55\u4e0d\u80fd\u6392\u9664\u3002" });

    const breadcrumb = contentEl.createDiv({ cls: "content-index-sync-folder-breadcrumb" });
    const root = breadcrumb.createEl("button", { text: "\u4ed3\u5e93\u6839\u76ee\u5f55" });
    root.onclick = () => {
      this.currentPath = "";
      this.query = "";
      this.render();
    };
    let traversed = "";
    for (const part of this.currentPath.split("/").filter(Boolean)) {
      traversed = traversed ? `${traversed}/${part}` : part;
      breadcrumb.createSpan({ text: " / ", cls: "content-index-sync-folder-separator" });
      const pathAtLevel = traversed;
      const step = breadcrumb.createEl("button", { text: part });
      step.onclick = () => {
        this.currentPath = pathAtLevel;
        this.query = "";
        this.render();
      };
    }

    const search = contentEl.createEl("input", {
      type: "search",
      placeholder: "\u641c\u7d22\u6587\u4ef6\u5939\u540d\u79f0\u6216\u8def\u5f84",
      cls: "content-index-sync-folder-search"
    });
    search.value = this.query;
    search.addEventListener("input", () => {
      this.query = search.value.trim();
      this.render();
    });
    if (this.query) {
      search.focus();
    }

    const folders = this.getFolders();
    const candidates = this.query
      ? folders.filter((folder) => folder.path.toLocaleLowerCase().includes(this.query.toLocaleLowerCase()))
      : folders.filter((folder) => parentPath(folder.path) === this.currentPath);
    const list = contentEl.createDiv({ cls: "content-index-sync-folder-list" });
    if (!candidates.length) {
      list.createEl("div", { text: "\u6ca1\u6709\u5339\u914d\u7684\u6587\u4ef6\u5939\u3002", cls: "content-index-sync-excluded-empty" });
      return;
    }
    for (const folder of candidates) {
      const row = list.createDiv({ cls: "content-index-sync-folder-row" });
      const open = row.createEl("button", { text: folder.name, cls: "content-index-sync-folder-open" });
      open.onclick = () => {
        this.currentPath = folder.path;
        this.query = "";
        this.render();
      };
      row.createEl("code", { text: folder.path, cls: "content-index-sync-folder-path" });
      const select = row.createEl("button", { text: "\u9009\u62e9", cls: "mod-cta" });
      select.onclick = async () => {
        this.close();
        await this.onSelect(normalizeVaultPath(folder.path));
      };
    }
  }
}

class ExclusionCleanupModal extends Modal {
  constructor(app, preview, onConfirm) {
    super(app);
    this.preview = preview;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "\u786e\u8ba4\u6e05\u7406\u5df2\u6392\u9664\u6587\u4ef6\u5939\u7684\u5185\u5bb9\u7d22\u5f15" });
    const body = contentEl.createEl("pre", { cls: "content-index-sync-output" });
    body.setText(formatExclusionCleanupPreview(this.preview));
    const actions = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    actions.createEl("button", { text: "\u53d6\u6d88" }).onclick = () => this.close();
    const confirm = actions.createEl("button", { text: "\u786e\u8ba4\u6e05\u7406" });
    confirm.addClass("mod-warning");
    confirm.onclick = async () => {
      this.close();
      await this.onConfirm();
    };
  }
}

function spawnProcess(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8"
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
}

function splitCommandLine(value) {
  const args = [];
  let current = "";
  let quote = null;
  let escaping = false;
  for (const char of value.trim()) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === "\\") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (escaping) {
    current += "\\";
  }
  if (current) {
    args.push(current);
  }
  return args;
}

function quoteCommandArg(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function localDateString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseCounts(stdout) {
  const counts = {};
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^([a-z_]+):\s*(\d+)$/);
    if (match) {
      counts[match[1]] = Number.parseInt(match[2], 10);
    }
  }
  return counts;
}

function formatCounts(counts) {
  const parts = [];
  if (Number.isInteger(counts.todo)) {
    parts.push(`待整理 ${counts.todo}`);
  }
  if (Number.isInteger(counts.review)) {
    parts.push(`待复核 ${counts.review}`);
  }
  if (Number.isInteger(counts.index_updates)) {
    parts.push(`更新索引 ${counts.index_updates}`);
  }
  if (Number.isInteger(counts.index_creates)) {
    parts.push(`新建索引 ${counts.index_creates}`);
  }
  if (Number.isInteger(counts.state_resets)) {
    parts.push(`重置摘要 ${counts.state_resets}`);
  }
  if (Number.isInteger(counts.index_entry_resets)) {
    parts.push(`重置索引条目 ${counts.index_entry_resets}`);
  }
  return parts.join("，");
}

function appendLog(vaultPath, logRelPath, commandText, result, output) {
  const logPath = vaultRelToFsPath(vaultPath, logRelPath);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const text = [
    "-----",
    new Date().toISOString(),
    commandText,
    `exit: ${result.exitCode}`,
    output
  ].join("\n") + "\n";
  fs.appendFileSync(logPath, text, "utf8");
}

function vaultRelToFsPath(vaultPath, relPath) {
  return path.join(vaultPath, ...relPath.split(/[\\/]/));
}

function normalizeVaultPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function normalizeExcludedFolders(values) {
  const folders = Array.isArray(values) ? values : [];
  const normalized = [];
  for (const value of folders) {
    const folder = normalizeVaultPath(value).replace(/\/+$/, "");
    if (!folder || folder === "." || folder.split("/").includes("..")) {
      continue;
    }
    if (normalized.some((existing) => folder === existing || folder.startsWith(`${existing}/`))) {
      continue;
    }
    for (let index = normalized.length - 1; index >= 0; index -= 1) {
      if (normalized[index].startsWith(`${folder}/`)) {
        normalized.splice(index, 1);
      }
    }
    normalized.push(folder);
  }
  return normalized.sort((a, b) => a.localeCompare(b));
}

function isPathExcluded(filePath, excludedFolders) {
  const normalized = normalizeVaultPath(filePath);
  return normalizeExcludedFolders(excludedFolders).some(
    (folder) => normalized === folder || normalized.startsWith(`${folder}/`)
  );
}

function formatExclusionCleanupPreview(preview) {
  const sections = [
    "\u4ee5\u4e0b\u66f4\u6539\u4f1a\u5728\u786e\u8ba4\u540e\u6267\u884c\u3002\u53d6\u6d88\u4e0d\u4f1a\u5199\u5165\u4efb\u4f55\u7d22\u5f15\u6216\u8fd0\u884c\u65f6\u72b6\u6001\u3002",
    "",
    "\u5c06\u5220\u9664\u7684\u5185\u5bb9\u7d22\u5f15\uff1a"
  ];
  appendPreviewPaths(sections, preview.index_deletes || [], "- ");
  sections.push("", "\u5c06\u79fb\u9664\u7684\u7b14\u8bb0\u6761\u76ee\uff1a");
  appendPreviewPaths(
    sections,
    (preview.note_entries || []).map((entry) => `${entry.owner_index} -> ${entry.source_note}`),
    "- "
  );
  sections.push("", "\u5c06\u79fb\u9664\u7684\u5b50\u7d22\u5f15\u5165\u53e3\uff1a");
  appendPreviewPaths(
    sections,
    (preview.child_entries || []).map((entry) => `${entry.owner_index} -> ${entry.child_index}`),
    "- "
  );
  if ((preview.state_files || []).length) {
    sections.push("", `\u5c06\u79fb\u9664 ${preview.state_files.length} \u6761\u5df2\u6392\u9664\u7b14\u8bb0\u7684\u8fd0\u884c\u65f6\u72b6\u6001\u3002`);
  }
  return sections.join("\n");
}

function appendPreviewPaths(lines, paths, prefix) {
  if (!paths.length) {
    lines.push("- \u65e0");
    return;
  }
  for (const path of paths) {
    lines.push(`${prefix}${path}`);
  }
}

function isIndexRelevantMarkdownPath(filePath) {
  const normalized = normalizeVaultPath(filePath);
  if (
    !normalized.toLowerCase().endsWith(".md")
    || normalized.endsWith("/内容索引.md")
    || normalized === "内容索引.md"
  ) {
    return false;
  }
  const parts = normalized.split("/");
  if (AUTO_CHECK_IGNORED_ROOTS.has(parts[0])) {
    return false;
  }
  return !parts.some((part) => AUTO_CHECK_IGNORED_PARTS.has(part));
}

function normalizePendingRenameEvents(values) {
  const rawEvents = Array.isArray(values) ? values : [];
  const events = [];
  for (const value of rawEvents) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const oldPath = normalizeVaultPath(value.old_path);
    const newPath = normalizeVaultPath(value.new_path);
    if (!oldPath || !newPath || oldPath === newPath) {
      continue;
    }
    const existing = events.find((event) => event.old_path === oldPath);
    if (existing) {
      existing.new_path = newPath;
      continue;
    }
    const chained = events.find((event) => event.new_path === oldPath);
    if (chained) {
      chained.new_path = newPath;
      continue;
    }
    events.push({ old_path: oldPath, new_path: newPath });
  }
  return events;
}

function appendPendingRenameEvent(values, oldPath, newPath) {
  return normalizePendingRenameEvents([
    ...normalizePendingRenameEvents(values),
    { old_path: oldPath, new_path: newPath }
  ]);
}

function isFullSyncCommand(args) {
  return args.includes("sync") && !args.includes("--scope");
}

function normalizeFileOpenMode(value) {
  return ["replace", "tab", "split"].includes(value) ? value : DEFAULT_SETTINGS.fileOpenMode;
}

function resolveFileOpenMode(defaultMode, options) {
  if (typeof options === "string") {
    return normalizeFileOpenMode(options);
  }
  if (options && typeof options === "object" && typeof options.mode === "string") {
    return normalizeFileOpenMode(options.mode);
  }
  return normalizeFileOpenMode(defaultMode);
}

function migrateLegacySettings(settings) {
  let changed = false;
  let migratedScriptPath = false;
  const legacyPaths = {
    statePath: [
      ".content-index/runtime/state.json",
      ".obsidian/plugins/content-index-sync/runtime/state.json"
    ],
    scriptPath: [
      ".content-index/content_index.py",
      ".obsidian/plugins/content-index-sync/engine/content_index.py"
    ],
    todoPath: [
      ".content-index/runtime/TODO.md",
      ".obsidian/plugins/content-index-sync/runtime/TODO.md"
    ],
    tasksPath: [
      ".content-index/runtime/tasks.json",
      ".obsidian/plugins/content-index-sync/runtime/tasks.json"
    ],
    logPath: [
      ".content-index/runtime/obsidian-plugin.log",
      ".obsidian/plugins/content-index-sync/runtime/obsidian-plugin.log"
    ]
  };

  for (const [key, [oldPath, newPath]] of Object.entries(legacyPaths)) {
    if (normalizeVaultPath(settings[key]) === oldPath) {
      settings[key] = newPath;
      changed = true;
      if (key === "scriptPath") {
        migratedScriptPath = true;
      }
    }
  }

  if (typeof settings.lastOpenedTaskKey !== "string") {
    settings.lastOpenedTaskKey = "";
    changed = true;
  }
  if (typeof settings.lastOpenedTaskAt !== "string") {
    settings.lastOpenedTaskAt = "";
    changed = true;
  }
  if (normalizeFileOpenMode(settings.fileOpenMode) !== settings.fileOpenMode) {
    settings.fileOpenMode = DEFAULT_SETTINGS.fileOpenMode;
    changed = true;
  }
  const normalizedExcludedFolders = normalizeExcludedFolders(settings.excludeFolders);
  if (
    !Array.isArray(settings.excludeFolders)
    || normalizedExcludedFolders.length !== settings.excludeFolders.length
    || normalizedExcludedFolders.some((folder, index) => folder !== settings.excludeFolders[index])
  ) {
    settings.excludeFolders = normalizedExcludedFolders;
    changed = true;
  }
  const normalizedRenameEvents = normalizePendingRenameEvents(settings.pendingRenameEvents);
  if (
    !Array.isArray(settings.pendingRenameEvents)
    || JSON.stringify(normalizedRenameEvents) !== JSON.stringify(settings.pendingRenameEvents)
  ) {
    settings.pendingRenameEvents = normalizedRenameEvents;
    changed = true;
  }

  if (migratedScriptPath && settings.lastStatus === "failed") {
    settings.lastStatus = "not_run";
    settings.lastAutoRunDate = "";
    changed = true;
  }

  return changed;
}

function parentPath(filePath) {
  const index = filePath.lastIndexOf("/");
  return index === -1 ? "" : filePath.slice(0, index);
}

function groupTasks(tasks) {
  const groups = {};
  for (const task of tasks) {
    const status = task.status || "unknown";
    if (!groups[status]) {
      groups[status] = [];
    }
    groups[status].push(task);
  }
  for (const groupTasks of Object.values(groups)) {
    groupTasks.sort(compareTasksByTime);
  }
  return groups;
}

function groupTasksByOwnerIndex(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    const ownerIndex = task.owner_index || "内容索引.md";
    if (!groups.has(ownerIndex)) {
      const folder = parentPath(ownerIndex);
      groups.set(ownerIndex, {
        ownerIndex,
        folder,
        folderLabel: folder || "仓库根目录",
        tasks: []
      });
    }
    groups.get(ownerIndex).tasks.push(task);
  }
  const ownerGroups = Array.from(groups.values());
  for (const group of ownerGroups) {
    group.tasks.sort(compareTasksByTime);
    group.latestTaskTime = group.tasks.length ? taskSortValue(group.tasks[0]) : 0;
  }
  return ownerGroups.sort((a, b) => {
    const timeDiff = b.latestTaskTime - a.latestTaskTime;
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.ownerIndex.localeCompare(b.ownerIndex);
  });
}

function groupMissingTasksByDirectory(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    const dir = missingDirLabel(task);
    if (!groups.has(dir)) {
      groups.set(dir, {
        dirLabel: dir,
        tasks: [],
        candidateCount: 0,
        latestTaskTime: 0
      });
    }
    const group = groups.get(dir);
    group.tasks.push(task);
    group.candidateCount += (task.high_confidence_move_candidates || []).length ? 1 : 0;
  }
  const missingGroups = Array.from(groups.values());
  for (const group of missingGroups) {
    group.tasks.sort(compareTasksByTime);
    group.latestTaskTime = group.tasks.length ? taskSortValue(group.tasks[0]) : 0;
  }
  return missingGroups.sort((a, b) => {
    const timeDiff = b.latestTaskTime - a.latestTaskTime;
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.dirLabel.localeCompare(b.dirLabel);
  });
}

function missingDirLabel(task) {
  const dir = task && (task.missing_dir || parentPath(task.source_note || ""));
  return dir || "仓库根目录";
}

function taskKey(task) {
  if (!task) {
    return "";
  }
  return [
    task.status || "",
    task.owner_index || "",
    task.source_note || "",
    task.line_hint || ""
  ].join("\u001f");
}

function taskSortValue(task) {
  const value = task && (task.task_sort_time || task.task_changed_at || task.first_seen_at || task.last_seen);
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareTasksByTime(a, b) {
  const timeDiff = taskSortValue(b) - taskSortValue(a);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  return taskKey(a).localeCompare(taskKey(b));
}

function formatTaskTime(value) {
  if (!value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString();
}

function nextTaskIndex(tasks, lastOpenedTaskKey) {
  if (!lastOpenedTaskKey) {
    return 0;
  }
  const keys = tasks.map(taskKey);
  const exact = keys.indexOf(lastOpenedTaskKey);
  if (exact !== -1) {
    return (exact + 1) % tasks.length;
  }
  return 0;
}

function statusLabel(status) {
  return {
    todo: "新增笔记待摘要",
    review: "内容变化待复核",
    missing: "源文件缺失待确认",
    moved: "疑似移动待确认",
    private: "私密占位"
  }[status] || status;
}

function statusShortLabel(status) {
  return {
    todo: "新增",
    review: "复核",
    missing: "缺失",
    moved: "移动",
    private: "私密"
  }[status] || status;
}

function statusCountsText(tasks) {
  const groups = groupTasks(tasks);
  return ["todo", "review", "missing", "moved", "private"]
    .map((status) => {
      const count = groups[status] ? groups[status].length : 0;
      return count ? `${statusShortLabel(status)} ${count}` : "";
    })
    .filter(Boolean)
    .join(" / ");
}

function tailLines(text, count) {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}
