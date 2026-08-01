const { Modal, Notice, Plugin, PluginSettingTab, Setting } = require("obsidian");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const DEFAULT_SETTINGS = {
  pythonCommand: "python",
  scriptPath: ".obsidian/plugins/content-index-sync/engine/content_index.py",
  autoRunDaily: true,
  autoRunDelayMs: 8000,
  dailyArgs: "sync --migrate --write --todo-report",
  manualArgs: "sync --migrate --write --todo-report",
  validateArgs: "validate",
  pruneMissingArgs: "sync --migrate --write --todo-report --prune-missing",
  todoPath: ".obsidian/plugins/content-index-sync/runtime/TODO.md",
  tasksPath: ".obsidian/plugins/content-index-sync/runtime/tasks.json",
  logPath: ".obsidian/plugins/content-index-sync/runtime/obsidian-plugin.log",
  lastAutoRunDate: "",
  lastRunAt: "",
  lastStatus: "not_run"
};

module.exports = class ContentIndexSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.isRunning = false;
    this.statusBarItem = this.addStatusBarItem();
    this.updateStatusBar();

    this.addRibbonIcon("refresh-cw", "同步内容索引", () => this.runManualSync());
    this.addRibbonIcon("clipboard-list", "查看待整理索引", () => this.showTaskDashboard());
    this.addRibbonIcon("file-search", "整理下一个索引条目", () => this.openNextTask());
    this.addRibbonIcon("book-open", "打开当前笔记的内容索引", () => this.openCurrentFileIndex());
    this.addRibbonIcon("folder-sync", "同步当前文件夹索引", () => this.syncCurrentFolder());
    this.addRibbonIcon("shield-check", "验证内容索引", () => this.runValidation());
    this.addRibbonIcon("trash-2", "确认移除缺失索引项", () => this.confirmPruneMissing());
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

    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => this.maybeRunDailySync(), this.settings.autoRunDelayMs);
    });
  }

  onunload() {
    this.isRunning = false;
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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
      return;
    }
    const today = localDateString();
    if (this.settings.lastAutoRunDate === today) {
      return;
    }
    this.settings.lastAutoRunDate = today;
    await this.saveSettings();
    await this.runScript(this.settings.dailyArgs, {
      label: "每日内容索引同步",
      showSuccessModal: false,
      showFailureModal: true
    });
  }

  async runManualSync() {
    await this.runScript(this.settings.manualArgs, {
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
    const args = `--scope "${folder}" ${this.settings.manualArgs}`;
    await this.runScript(args, {
      label: "当前文件夹内容索引同步",
      showSuccessModal: true,
      showFailureModal: true
    });
  }

  async confirmPruneMissing() {
    new ConfirmModal(
      this.app,
      "确认移除缺失索引项",
      "这个操作会把已经确认不存在的源笔记条目从内容索引和状态中移除。请先确认这些笔记不是误删或刚移动。",
      async () => {
        await this.runScript(this.settings.pruneMissingArgs, {
          label: "移除缺失索引项",
          showSuccessModal: true,
          showFailureModal: true
        });
      }
    ).open();
  }

  async runScript(argString, options) {
    if (this.isRunning) {
      new Notice("内容索引任务正在运行。", 4000);
      return;
    }

    let vaultPath;
    try {
      vaultPath = this.getVaultPath();
    } catch (error) {
      new Notice(error.message, 8000);
      return;
    }

    const args = [this.settings.scriptPath, ...splitCommandLine(argString)];
    const commandText = `${this.settings.pythonCommand} ${args.join(" ")}`;
    this.isRunning = true;
    this.settings.lastRunAt = new Date().toISOString();
    this.settings.lastStatus = "running";
    await this.saveSettings();
    this.updateStatusBar();
    new Notice(`${options.label}开始。`, 3000);

    try {
      const result = await spawnProcess(this.settings.pythonCommand, args, vaultPath);
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      appendLog(vaultPath, this.settings.logPath, commandText, result, output);

      if (result.exitCode === 0) {
        const counts = parseCounts(result.stdout);
        const detail = formatCounts(counts);
        this.settings.lastStatus = "ok";
        await this.saveSettings();
        new Notice(detail ? `${options.label}完成：${detail}` : `${options.label}完成。`, 7000);
        if (options.showSuccessModal) {
          new OutputModal(this.app, options.label, output || "完成。").open();
        }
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
    }
  }

  showTaskDashboard() {
    const tasks = this.loadTasks();
    if (!tasks) {
      new Notice("待整理任务还没有生成。请先同步内容索引。", 6000);
      return;
    }
    new TaskDashboardModal(this.app, this, tasks).open();
  }

  async openNextTask() {
    const tasks = this.loadTasks();
    if (!tasks || !tasks.tasks.length) {
      new Notice("当前没有待整理索引任务。", 5000);
      return;
    }
    await this.openTask(tasks.tasks[0]);
  }

  async openTask(task) {
    if (task.source_exists) {
      await this.openVaultFile(task.source_note, false);
    }
    await this.openVaultFile(task.owner_index, true);
    new Notice(task.action_hint || "请整理该索引条目。", 7000);
  }

  async openCurrentFileIndex() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      new Notice("请先打开一篇 Markdown 笔记。", 5000);
      return;
    }
    const ownerIndex = ownerIndexForNote(active.path);
    await this.openVaultFile(ownerIndex, true);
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

  async openVaultFile(relPath, split) {
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!file) {
      new Notice(`找不到文件：${relPath}`, 7000);
      return;
    }
    const leaf = split ? this.app.workspace.getLeaf("split", "vertical") : this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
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
      .setName("立即同步")
      .setDesc("运行手动同步参数。")
      .addButton((button) =>
        button.setButtonText("运行").setCta().onClick(() => this.plugin.runManualSync())
      );

    new Setting(containerEl)
      .setName("待整理面板")
      .setDesc("查看新增、变更、缺失和疑似移动的索引任务。")
      .addButton((button) =>
        button.setButtonText("打开").onClick(() => this.plugin.showTaskDashboard())
      );

    new Setting(containerEl)
      .setName("验证索引")
      .setDesc("检查覆盖、重复和断链。")
      .addButton((button) =>
        button.setButtonText("验证").onClick(() => this.plugin.runValidation())
      );
  }
}

class TaskDashboardModal extends Modal {
  constructor(app, plugin, payload) {
    super(app);
    this.plugin = plugin;
    this.payload = payload;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "内容索引待整理" });
    contentEl.createEl("p", {
      text: `共 ${this.payload.task_count || 0} 项，生成时间：${this.payload.generated_at || "未知"}`
    });

    const toolbar = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    toolbar.createEl("button", { text: "同步" }).onclick = () => this.plugin.runManualSync();
    toolbar.createEl("button", { text: "整理下一个" }).onclick = () => this.plugin.openNextTask();
    toolbar.createEl("button", { text: "验证" }).onclick = () => this.plugin.runValidation();
    toolbar.createEl("button", { text: "日志" }).onclick = () => this.plugin.showLog();

    const groups = groupTasks(this.payload.tasks || []);
    for (const status of ["todo", "review", "missing", "moved", "private"]) {
      const tasks = groups[status] || [];
      if (!tasks.length) {
        continue;
      }
      contentEl.createEl("h3", { text: `${statusLabel(status)}（${tasks.length}）` });
      for (const task of tasks) {
        const row = contentEl.createDiv({ cls: `content-index-sync-task content-index-sync-task-${status}` });
        row.createEl("div", { text: task.title || task.source_note, cls: "content-index-sync-task-title" });
        row.createEl("div", {
          text: `源笔记：${task.source_note}`,
          cls: "content-index-sync-task-path"
        });
        row.createEl("div", {
          text: `应整理索引：${task.owner_index}${task.line_hint ? `:${task.line_hint}` : ""}`,
          cls: "content-index-sync-task-path"
        });
        row.createEl("div", { text: task.action_hint || "", cls: "content-index-sync-task-hint" });
        const buttons = row.createDiv({ cls: "content-index-sync-task-actions" });
        buttons.createEl("button", { text: "同时打开" }).onclick = () => this.plugin.openTask(task);
        if (task.source_exists) {
          buttons.createEl("button", { text: "源笔记" }).onclick = () => this.plugin.openVaultFile(task.source_note, false);
        }
        buttons.createEl("button", { text: "索引" }).onclick = () => this.plugin.openVaultFile(task.owner_index, true);
      }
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
  constructor(app, title, body, onConfirm) {
    super(app);
    this.title = title;
    this.body = body;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.title });
    contentEl.createEl("p", { text: this.body });
    const actions = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    actions.createEl("button", { text: "取消" }).onclick = () => this.close();
    const confirm = actions.createEl("button", { text: "确认移除" });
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
      shell: false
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

function parentPath(filePath) {
  const index = filePath.lastIndexOf("/");
  return index === -1 ? "" : filePath.slice(0, index);
}

function ownerIndexForNote(filePath) {
  const parent = parentPath(filePath);
  return parent ? `${parent}/内容索引.md` : "内容索引.md";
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
  return groups;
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

function tailLines(text, count) {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}
