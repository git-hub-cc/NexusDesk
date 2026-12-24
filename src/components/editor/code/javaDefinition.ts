import { fsApi } from "@/utils/api";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";

export async function findJavaType(root: string, name: string, qualifiedName?: string): Promise<string | null> {
  const pending = [root];
  let visited = 0;
  while (pending.length && visited++ < 4000) {
    const dir = pending.pop()!;
    let entries;
    try { entries = await fsApi.readDirectory(dir, true); } catch { continue; }
    for (const entry of entries) {
      if (entry.isLeaf && entry.name === `${name}.java`) {
        if (!qualifiedName) return entry.id;
        let content: string;
        try { content = await fsApi.readFile(entry.id); } catch { continue; }
        const packageName = qualifiedName.slice(0, qualifiedName.lastIndexOf("."));
        if (new RegExp(`\\bpackage\\s+${packageName.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\s*;`).test(content)) return entry.id;
      }
      if (!entry.isLeaf && !["target", ".git", "node_modules", "build"].includes(entry.name)) pending.push(entry.id);
    }
  }
  return null;
}

export async function findJavaMethod(root: string, name: string): Promise<{ path: string; line: number } | null> {
  const pending = [root];
  let visited = 0;
  while (pending.length && visited++ < 4000) {
    const dir = pending.pop()!;
    let entries;
    try { entries = await fsApi.readDirectory(dir, true); } catch { continue; }
    for (const entry of entries) {
      if (entry.isLeaf && entry.name.endsWith(".java")) {
        let content: string;
        try { content = await fsApi.readFile(entry.id); } catch { continue; }
        const lines = content.split(/\r?\n/);
        const escaped = name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&");
        const declaration = new RegExp(`^[\\t ]*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|<[^>]+>)\\s+)*[\\w$<>?,.\\[\\] ]+\\b${escaped}\\s*\\(`);
        const line = lines.findIndex(value => !/\\breturn\\b|=/.test(value) && declaration.test(value));
        if (line >= 0) return { path: entry.id, line: line + 1 };
      } else if (!entry.isLeaf && !["target", ".git", "node_modules", "build"].includes(entry.name)) pending.push(entry.id);
    }
  }
  return null;
}

export function javaSymbolAt(line: string, offset: number): string | null {
  const start = line.slice(0, offset).search(/[\w$]+$/);
  if (start < 0) return null;
  const match = line.slice(start).match(/^[\w$]+/);
  return match?.[0] ?? null;
}

export function javaDefinitionPlugin(pane: "left" | "right") {
  const setHovered = StateEffect.define<{ from: number; to: number } | null>();
  const hovered = StateField.define({
    create: () => Decoration.none,
    update(value, transaction) {
      value = value.map(transaction.changes);
      for (const effect of transaction.effects) if (effect.is(setHovered)) {
        return effect.value ? Decoration.set([Decoration.mark({ class: "cm-java-definition-hover", attributes: { title: "Ctrl + 点击跳转到定义" } }).range(effect.value.from, effect.value.to)]) : Decoration.none;
      }
      return value;
    },
    provide: field => EditorView.decorations.from(field),
  });
  return [hovered, ViewPlugin.fromClass(class {
    constructor(readonly view: EditorView) {
      view.contentDOM.addEventListener("mousedown", this.down, true);
      view.contentDOM.addEventListener("click", this.click, true);
      view.contentDOM.addEventListener("mousemove", this.move);
      view.contentDOM.addEventListener("mouseleave", this.clear);
      window.addEventListener("keydown", this.key);
      window.addEventListener("keyup", this.key);
      window.addEventListener("blur", this.clear);
    }
    private target(event: MouseEvent) {
      if (!event.ctrlKey || event.button !== 0) return null;
      if (!this.isJava()) return null;
      const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return null;
      const line = this.view.state.doc.lineAt(pos);
      const offset = pos - line.from;
      const symbol = javaSymbolAt(line.text, offset);
      if (!symbol) return null;
      const symbolStart = offset - (line.text.slice(0, offset).match(/[\w$]+$/)?.[0].length ?? 0);
      const methodLike = /^\s*\(/.test(line.text.slice(symbolStart + symbol.length));
      return { symbol, line: line.text, methodLike };
    }
    private isJava() {
      const state = useWorkspaceStore.getState();
      const id = state[pane === "left" ? "activeLeftTabId" : "activeRightTabId"];
      return state[pane === "left" ? "leftTabs" : "rightTabs"].find(tab => tab.id === id)?.path.toLowerCase().endsWith(".java") ?? false;
    }
    private hover(event: MouseEvent) {
      if (!event.ctrlKey || !this.isJava()) { this.view.dispatch({ effects: setHovered.of(null) }); return; }
      const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) { this.view.dispatch({ effects: setHovered.of(null) }); return; }
      const line = this.view.state.doc.lineAt(pos);
      const symbol = javaSymbolAt(line.text, pos - line.from);
      if (!symbol) { this.view.dispatch({ effects: setHovered.of(null) }); return; }
      const from = (line.text.slice(0, pos - line.from).match(/[\w$]+$/)?.[0].length ?? 0);
      this.view.dispatch({ effects: setHovered.of({ from: pos - from, to: pos - from + symbol.length }) });
    }
    private move = (event: MouseEvent) => { this.lastX = event.clientX; this.lastY = event.clientY; this.hover(event); };
    private key = (event: KeyboardEvent) => { if (event.key === "Control") this.hover(new MouseEvent("mousemove", { clientX: this.lastX, clientY: this.lastY, ctrlKey: event.type === "keydown" })); };
    private lastX = 0;
    private lastY = 0;
    private clear = () => this.view.dispatch({ effects: setHovered.of(null) });
    private down = (event: MouseEvent) => { if (this.target(event)) event.preventDefault(); };
    private click = (event: MouseEvent) => {
      const target = this.target(event);
      const tab = useWorkspaceStore.getState().leftTabs.concat(useWorkspaceStore.getState().rightTabs).find(item => item.id === useWorkspaceStore.getState()[pane === "left" ? "activeLeftTabId" : "activeRightTabId"]);
      const root = useWorkspaceStore.getState().rootPath;
      if (!target || !tab || !root || !/\.java$/i.test(tab.path)) return;
      event.preventDefault(); event.stopPropagation();
      const sourcePath = tab.path;
      const sourcePos = this.view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? this.view.state.selection.main.head;
      // 将 Ctrl 点击视为一次导航操作，先保留跳转前的位置。
      useWorkspaceStore.getState().pushNavLocation(sourcePath, sourcePos);
      const imported = tab.content?.match(new RegExp(`import\\s+([\\w.]+\\.${target.symbol})\\s*;`));
      void (async () => {
        const method = target.methodLike ? await findJavaMethod(root, target.symbol) : null;
        const path = method?.path ?? await findJavaType(root, target.symbol, imported?.[1]);
        const result = path ?? method?.path;
        if (!result) return;
        await openWorkspaceFile(result, { pane, title: target.symbol });
        const line = method?.path === result ? method.line : 1;
        const destinationTab = useWorkspaceStore.getState()[pane === "left" ? "leftTabs" : "rightTabs"]
          .find(item => item.path === result);
        const destinationPos = destinationTab?.content
          ?.split(/\r?\n/)
          .slice(0, line - 1)
          .reduce((length, value) => length + value.length + 1, 0) ?? 0;
        // 历史偏移与实际跳转位置保持一致，前进时才能回到方法定义处。
        useWorkspaceStore.getState().pushNavLocation(result, destinationPos);
        useWorkspaceStore.setState({ editorJump: { path: result, pane, line, column: 1 } });
      })().catch(console.error);
    };
    destroy() {
      this.view.contentDOM.removeEventListener("mousedown", this.down, true);
      this.view.contentDOM.removeEventListener("click", this.click, true);
      this.view.contentDOM.removeEventListener("mousemove", this.move);
      this.view.contentDOM.removeEventListener("mouseleave", this.clear);
      window.removeEventListener("keydown", this.key);
      window.removeEventListener("keyup", this.key);
      window.removeEventListener("blur", this.clear);
    }
  }, { decorations: value => value.view.state.field(hovered) }), EditorView.baseTheme({ ".cm-java-definition-hover": { textDecoration: "underline", textDecorationColor: "var(--ide-link)", textUnderlineOffset: "2px", cursor: "pointer" } })];
}
