import { randomUUID } from "node:crypto";
import type { App } from "obsidian";
import { sha256 } from "../domain/metadata";
import type { SyncPlan, TransactionOperation, TransactionRecord } from "../domain/model";
import { validationFailureCount } from "../domain/validator";
import type { RuntimeRepository } from "../infrastructure/runtime-repository";

export interface TransactionHooks {
  validateWrittenTarget(): Promise<void>;
  validateFinalVault(): Promise<void>;
  commitRuntime(): Promise<void>;
}

export class TransactionService {
  constructor(private readonly app: App, private readonly runtime: RuntimeRepository) {}

  private transactionFromPlan(plan: SyncPlan): TransactionRecord {
    const operations: TransactionOperation[] = [
      ...plan.writes.map((write) => ({
        path: write.path,
        kind: write.beforeText === null ? "create" as const : "update" as const,
        beforeText: write.beforeText,
        afterText: write.afterText,
        beforeHash: write.beforeText === null ? null : sha256(write.beforeText),
        afterHash: sha256(write.afterText)
      })),
      ...plan.deletions.map((path) => ({
        path,
        kind: "delete" as const,
        beforeText: null,
        afterText: null,
        beforeHash: null,
        afterHash: null
      }))
    ];
    return {
      id: `${Date.now()}-${randomUUID()}`,
      status: "prepared",
      createdAt: new Date().toISOString(),
      operations
    };
  }

  async execute(plan: SyncPlan, hooks: TransactionHooks): Promise<void> {
    if (plan.blockedDeletions.length > 0) throw new Error("Full maintenance has blocked index deletions; resolve them before applying the plan.");
    if (plan.blockedChanges.length > 0) throw new Error("Full maintenance has blocked index rewrites; resolve them before applying the plan.");
    if (validationFailureCount(plan.validation) > 0) throw new Error("Target index plan failed validation and cannot be written.");
    const transaction = this.transactionFromPlan(plan);
    for (const operation of transaction.operations.filter((item) => item.kind === "delete")) {
      const file = this.app.vault.getFileByPath(operation.path);
      if (file) {
        operation.beforeText = await this.app.vault.read(file);
        operation.beforeHash = sha256(operation.beforeText);
      }
    }
    await this.runtime.saveTransaction(transaction);
    try {
      transaction.status = "writing";
      await this.runtime.saveTransaction(transaction);
      for (const operation of transaction.operations.filter((item) => item.kind !== "delete")) {
        await this.applyWrite(operation);
      }
      transaction.status = "written";
      await this.runtime.saveTransaction(transaction);
      await hooks.validateWrittenTarget();
      for (const operation of transaction.operations.filter((item) => item.kind === "delete")) {
        const file = this.app.vault.getFileByPath(operation.path);
        if (file) {
          const current = await this.app.vault.read(file);
          if (operation.beforeHash && sha256(current) !== operation.beforeHash) {
            throw new Error(`Delete precondition failed: ${operation.path}`);
          }
          await this.app.fileManager.trashFile(file);
        }
      }
      await hooks.validateFinalVault();
      await hooks.commitRuntime();
      transaction.status = "committed";
      await this.runtime.saveTransaction(transaction);
    } catch (error) {
      transaction.status = "rolling_back";
      transaction.error = error instanceof Error ? error.stack ?? error.message : String(error);
      await this.runtime.saveTransaction(transaction);
      await this.rollback(transaction);
      throw error;
    }
  }

  async recoverIncompleteTransactions(): Promise<number> {
    const transactions = await this.runtime.loadIncompleteTransactions();
    for (const transaction of transactions) {
      if (transaction.status === "prepared") {
        transaction.status = "rolled_back";
        await this.runtime.saveTransaction(transaction);
        continue;
      }
      transaction.status = "rolling_back";
      await this.runtime.saveTransaction(transaction);
      await this.rollback(transaction);
    }
    return transactions.length;
  }

  private async applyWrite(operation: TransactionOperation): Promise<void> {
    if (operation.kind === "create") {
      if (this.app.vault.getAbstractFileByPath(operation.path)) throw new Error(`Create precondition failed: ${operation.path}`);
      await this.app.vault.create(operation.path, operation.afterText ?? "");
      return;
    }
    const file = this.app.vault.getFileByPath(operation.path);
    if (!file) throw new Error(`Update target disappeared: ${operation.path}`);
    await this.app.vault.process(file, (current) => {
      if (sha256(current) !== operation.beforeHash) throw new Error(`Update precondition failed: ${operation.path}`);
      return operation.afterText ?? current;
    });
  }

  private async rollback(transaction: TransactionRecord): Promise<void> {
    const conflicts: string[] = [];
    for (const operation of [...transaction.operations].reverse()) {
      try {
        const file = this.app.vault.getFileByPath(operation.path);
        if (operation.kind === "create") {
          if (file) {
            const current = await this.app.vault.read(file);
            if (operation.afterHash && sha256(current) !== operation.afterHash) throw new Error(`Rollback conflict: ${operation.path}`);
            await this.app.fileManager.trashFile(file);
          }
          continue;
        }
        if (operation.beforeText === null) continue;
        if (file) {
          await this.app.vault.process(file, (current) => {
            const currentHash = sha256(current);
            if (currentHash === operation.beforeHash) return current;
            if (operation.afterHash && currentHash !== operation.afterHash && operation.kind !== "delete") {
              throw new Error(`Rollback conflict: ${operation.path}`);
            }
            if (operation.kind === "delete" && currentHash !== operation.beforeHash) throw new Error(`Rollback conflict: ${operation.path}`);
            return operation.beforeText ?? current;
          });
        } else {
          await this.app.vault.create(operation.path, operation.beforeText);
        }
      } catch (rollbackError) {
        conflicts.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
      }
    }
    if (conflicts.length === 0) {
      transaction.status = "rolled_back";
      await this.runtime.saveTransaction(transaction);
      return;
    }
    transaction.status = "failed";
    transaction.error = `${transaction.error ?? ""}\nRollback failed: ${conflicts.join("；")}`.trim();
    await this.runtime.saveTransaction(transaction);
    throw new Error(`Transaction failed and automatic rollback also failed: ${transaction.id}`);
  }
}
