const { Modal, Notice, Plugin, PluginSettingTab, Setting } = require("obsidian");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const DEFAULT_SETTINGS = {
  pythonCommand: "python",
  scriptPath: ".content-index/content_index.py",
  autoRunDaily: true,
  autoRunDelayMs: 8000,
  dailyArgs: "sync --migrate --write --todo-report",
  manualArgs: "sync --migrate --write --todo-report",
  validateArgs: "validate",
  todoPath: ".content-index/runtime/TODO.md",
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

    this.addRibbonIcon("list-checks", "同步内容索引", () => {
      this.runManualSync();
    }).addClass("content-index-sync-ribbon");

    this.addCommand({
      id: "sync-content-index",
      name: "同步内容索引",
      callback: () => this.runManualSync()
    });

    this.addCommand({
      id: "validate-content-index",
      name: "验证内容索引",
      callback: () => this.runValidation()
    });

    this.addCommand({
      id: "show-content-index-todo",
      name: "显示内容索引待整理清单",
      callback: () => this.showTodoReport()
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
      throw new Error("Content Index Sync requires the Obsidian desktop file-system adapter.");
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
      appendLog(vaultPath, commandText, result, output);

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
      appendLog(vaultPath, commandText, { exitCode: "spawn_error", stdout: "", stderr: String(error) }, String(error));
      new Notice(`${options.label}无法启动：${error.message}`, 10000);
      if (options.showFailureModal) {
        new OutputModal(this.app, `${options.label}无法启动`, String(error.stack || error)).open();
      }
    } finally {
      this.isRunning = false;
      this.updateStatusBar();
    }
  }

  showTodoReport() {
    let vaultPath;
    try {
      vaultPath = this.getVaultPath();
    } catch (error) {
      new Notice(error.message, 8000);
      return;
    }
    const todoPath = path.join(vaultPath, ...this.settings.todoPath.split(/[\\/]/));
    if (!fs.existsSync(todoPath)) {
      new Notice("待整理清单还没有生成。请先同步内容索引。", 6000);
      return;
    }
    const text = fs.readFileSync(todoPath, "utf8");
    new OutputModal(this.app, "内容索引待整理清单", text).open();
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
      .setName("索引脚本路径")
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
        button.setButtonText("运行").setCta().onClick(() => {
          this.plugin.runManualSync();
        })
      );

    new Setting(containerEl)
      .setName("显示待整理清单")
      .setDesc("查看最新的 INDEX_TODO / INDEX_REVIEW 清单。")
      .addButton((button) =>
        button.setButtonText("打开").onClick(() => {
          this.plugin.showTodoReport();
        })
      );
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

function appendLog(vaultPath, commandText, result, output) {
  const runtimeDir = path.join(vaultPath, ".content-index", "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const logPath = path.join(runtimeDir, "obsidian-plugin.log");
  const text = [
    "-----",
    new Date().toISOString(),
    commandText,
    `exit: ${result.exitCode}`,
    output
  ].join("\n") + "\n";
  fs.appendFileSync(logPath, text, "utf8");
}
