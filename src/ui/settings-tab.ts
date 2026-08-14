import { PluginSettingTab, Setting, type App } from "obsidian";
import type { ContentIndexPluginApi } from "./api";

function parseFolderLines(value: string): string[] {
  return [...new Set(value.split(/\r?\n/u).map((line) => line.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")).filter(Boolean))].sort();
}

export class ContentIndexSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ContentIndexPluginApi) {
    super(app, plugin as never);
  }

  override display(): void {
    this.containerEl.empty();
    new Setting(this.containerEl).setName("日常维护").setHeading();
    new Setting(this.containerEl)
      .setName("自动增量维护")
      .setDesc("新建、修改、移动和删除笔记后，自动维护受影响的索引。")
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.automaticIncrementalSync).onChange(async (value) => {
        this.plugin.settings.automaticIncrementalSync = value;
        await this.plugin.saveSettings();
      }));
    new Setting(this.containerEl)
      .setName("编辑停止等待时间")
      .setDesc("连续编辑停止后等待多少秒再更新索引。")
      .addText((text) => text.setValue(String(this.plugin.settings.modifyDebounceMs / 1000)).onChange(async (value) => {
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds >= 1 && seconds <= 300) {
          this.plugin.settings.modifyDebounceMs = Math.round(seconds * 1000);
          await this.plugin.saveSettings();
        }
      }));
    new Setting(this.containerEl)
      .setName("每周完整维护")
      .setDesc("定期完整校对仓库、收敛索引结构并清理冗余索引。")
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.deepMaintenanceEnabled).onChange(async (value) => {
        this.plugin.settings.deepMaintenanceEnabled = value;
        await this.plugin.saveSettings();
      }));
    new Setting(this.containerEl)
      .setName("完整维护间隔")
      .setDesc("默认每7天执行一次。")
      .addText((text) => text.setValue(String(this.plugin.settings.deepMaintenanceIntervalDays)).onChange(async (value) => {
        const days = Number(value);
        if (Number.isInteger(days) && days >= 1 && days <= 90) {
          this.plugin.settings.deepMaintenanceIntervalDays = days;
          await this.plugin.saveSettings();
        }
      }));
    new Setting(this.containerEl)
      .setName("最近内容数量")
      .setDesc("每个索引展示最近新增或有效修改的笔记数量。")
      .addText((text) => text.setValue(String(this.plugin.settings.recentCount)).onChange(async (value) => {
        const count = Number(value);
        if (Number.isInteger(count) && count >= 0 && count <= 20) {
          this.plugin.settings.recentCount = count;
          await this.plugin.saveSettings();
        }
      }));

    new Setting(this.containerEl).setName("显示").setHeading();
    new Setting(this.containerEl)
      .setName("待整理标记颜色")
      .setDesc("用于 INDEX_TODO、INDEX_REVIEW、INDEX_MISSING、INDEX_MOVED? 和 INDEX_PRIVATE；更改后自动更新现有内容索引。")
      .addColorPicker((picker) => picker.setValue(this.plugin.settings.markerColor).onChange(async (value) => {
        await this.plugin.updateMarkerColor(value);
      }));

    new Setting(this.containerEl).setName("内容范围").setHeading();
    new Setting(this.containerEl)
      .setName("排除目录")
      .setDesc("每行一个仓库相对目录；目录及其后代不会进入公共内容索引。")
      .addTextArea((area) => area.setValue(this.plugin.settings.excludedFolders.join("\n")).onChange(async (value) => {
        this.plugin.settings.excludedFolders = parseFolderLines(value);
        await this.plugin.saveSettings();
      }));
    new Setting(this.containerEl)
      .setName("始终建立索引的目录")
      .setDesc("每行一个仓库相对目录。一级内容目录已经自动固定，无需重复填写。")
      .addTextArea((area) => area.setValue(this.plugin.settings.alwaysIndexFolders.join("\n")).onChange(async (value) => {
        this.plugin.settings.alwaysIndexFolders = parseFolderLines(value);
        await this.plugin.saveSettings();
      }));
    new Setting(this.containerEl)
      .setName("按时间排序的目录")
      .setDesc("每行一个目录；默认包含日记。")
      .addTextArea((area) => area.setValue(this.plugin.settings.chronologicalFolders.join("\n")).onChange(async (value) => {
        this.plugin.settings.chronologicalFolders = parseFolderLines(value);
        await this.plugin.saveSettings();
      }));

    new Setting(this.containerEl).setName("索引结构").setHeading();
    this.numberSetting("详细笔记目标上限", "默认15。叶目录无法继续拆分时会完整显示并产生维护提示。", "noteCapacity", 4, 100);
    this.numberSetting("页面可见项目目标上限", "包含详细笔记和直属子目录入口，默认24。", "visibleItemCapacity", 8, 150);
    this.numberSetting("最大上浮层数", "笔记从所在目录向上归属索引的最大层数，默认2。", "maxNoteLift", 0, 8);

    new Setting(this.containerEl).setName("文件打开方式").addDropdown((dropdown) => {
      dropdown.addOption("replace", "覆盖当前标签页").addOption("tab", "新标签页").addOption("split", "右侧分屏");
      dropdown.setValue(this.plugin.settings.fileOpenMode).onChange(async (value) => {
        this.plugin.settings.fileOpenMode = value as typeof this.plugin.settings.fileOpenMode;
        await this.plugin.saveSettings();
      });
    });
    new Setting(this.containerEl)
      .setName("应用结构参数")
      .setDesc("先生成完整维护预览，不会立即改写索引。")
      .addButton((button) => button.setButtonText("预览完整维护").onClick(() => void this.plugin.previewFullMaintenance()));
  }

  private numberSetting(
    name: string,
    description: string,
    key: "noteCapacity" | "visibleItemCapacity" | "maxNoteLift",
    minimum: number,
    maximum: number
  ): void {
    new Setting(this.containerEl).setName(name).setDesc(description).addText((text) => {
      text.setValue(String(this.plugin.settings[key])).onChange(async (value) => {
        const number = Number(value);
        if (Number.isInteger(number) && number >= minimum && number <= maximum) {
          this.plugin.settings[key] = number;
          await this.plugin.saveSettings();
        }
      });
    });
  }
}
