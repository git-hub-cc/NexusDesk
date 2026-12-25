import { pathKey } from "../../../utils/paths";

type Operation = { undo: () => Promise<void>; redo: () => Promise<void> };

// 重放失败时保留栈记录，以便解决名称冲突后重试。
export class FileOperationHistory {
  private undoStack: Operation[] = [];
  private redoStack: Operation[] = [];
  private replaying = false;
  private project: string | null = null;
  private group: Operation[] | null = null;

  get canUndo() { return this.undoStack.length > 0; }

  selectProject(project: string | null) {
    const normalizedProject = project === null ? null : pathKey(project);
    if (this.project !== normalizedProject) {
      this.project = normalizedProject;
      this.clear();
    }
  }
  clear() { this.undoStack = []; this.redoStack = []; this.group = null; }
  beginGroup() { if (!this.replaying) this.group = []; }
  endGroup() {
    const operations = this.group;
    this.group = null;
    if (!operations?.length) return;
    // 部分失败时保留进度，避免重试时重复已完成的步骤。
    let applied = operations.length;
    this.record({
      undo: async () => {
        while (applied > 0) { await operations[applied - 1].undo(); applied--; }
      },
      redo: async () => {
        while (applied < operations.length) { await operations[applied].redo(); applied++; }
      },
    });
  }
  record(operation: Operation) {
    if (this.replaying) return;
    if (this.group) { this.group.push(operation); return; }
    this.undoStack.push(operation);
    this.redoStack = [];
  }
  async replay(redo = false) {
    if (this.replaying) return;
    const source = redo ? this.redoStack : this.undoStack;
    const target = redo ? this.undoStack : this.redoStack;
    const operation = source[source.length - 1];
    if (!operation) return;
    this.replaying = true;
    try {
      await (redo ? operation.redo() : operation.undo());
      source.pop();
      target.push(operation);
    } finally { this.replaying = false; }
  }
}

export const fileOperationHistory = new FileOperationHistory();
