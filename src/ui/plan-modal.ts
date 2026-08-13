import { Modal } from "obsidian";
import type { SyncPlan } from "../domain/model";
import { validationFailureCount } from "../domain/validator";

export class PlanModal extends Modal {
  constructor(
    app: ConstructorParameters<typeof Modal>[0],
    private readonly titleText: string,
    private readonly plan: SyncPlan,
    private readonly applyLabel: string | null,
    private readonly onApply?: () => Promise<void>
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(this.titleText);
    const { contentEl } = this;
    contentEl.empty();
    const summary = [
      ["纳入笔记", this.plan.validation.sourceNotes],
      ["目标索引", this.plan.validation.indexes],
      ["将更新或创建", this.plan.writes.length],
      ["将移入回收站", this.plan.deletions.length],
      ["阻止删除", this.plan.blockedDeletions.length],
      ["阻止改写", this.plan.blockedChanges.length],
      ["笔记新增", this.plan.newFiles.length],
      ["笔记变化", this.plan.changedFiles.length],
      ["笔记缺失", this.plan.missingFiles.length],
      ["移动或重命名", this.plan.movedFiles.size],
      ["验证失败", validationFailureCount(this.plan.validation)]
    ];
    const table = contentEl.createEl("table", { cls: "content-index-sync-summary-table" });
    for (const [label, value] of summary) {
      const row = table.createEl("tr");
      row.createEl("td", { text: String(label) });
      row.createEl("td", { text: String(value) });
    }
    if (this.plan.blockedDeletions.length > 0) {
      contentEl.createEl("h3", { text: "被阻止的索引删除" });
      for (const item of this.plan.blockedDeletions) {
        contentEl.createEl("p", { text: `${item.path}：${item.reasons.join("；")}` });
      }
    }
    if (this.plan.blockedChanges.length > 0) {
      contentEl.createEl("h3", { text: "被阻止的索引改写" });
      for (const item of this.plan.blockedChanges) {
        contentEl.createEl("p", { text: `${item.path}：${item.reasons.join("；")}` });
      }
    }
    if (this.plan.topology.overlongIndexes.length > 0) {
      contentEl.createEl("h3", { text: "无法自动拆分的长索引" });
      for (const path of this.plan.topology.overlongIndexes) contentEl.createEl("p", { text: path });
    }
    const actions = contentEl.createDiv({ cls: "content-index-sync-toolbar" });
    actions.createEl("button", { text: "关闭" }).onclick = () => this.close();
    if (this.applyLabel && this.onApply) {
      const button = actions.createEl("button", { text: this.applyLabel, cls: "mod-cta" });
      button.disabled = validationFailureCount(this.plan.validation) > 0
        || this.plan.blockedDeletions.length > 0
        || this.plan.blockedChanges.length > 0;
      button.onclick = async () => {
        button.disabled = true;
        await this.onApply?.();
        this.close();
      };
    }
  }
}
