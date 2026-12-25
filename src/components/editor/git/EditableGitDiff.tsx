import { useEffect, useRef, useState } from "react";
import { Compartment, EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, drawSelection, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { fsApi, gitApi, type TextSnapshot } from "@/utils/api";
import { type DiffChange } from "@/features/git/utils/gitDiff";
import { DiffOverview } from "./DiffOverview";
import { useDiffSplit } from "./useDiffSplit";

const inlineHighlight = Decoration.mark({ class: "git-diff-inline" });

export function EditableGitDiff({ path, contents, initialContent, title, labels, onChange, onLoad, loadSnapshot, saveStatus, saveError, initialEdge, onBoundary, navigationBusy, unavailableDirections }: {
  path: string; patch: string; contents?: [string, string]; initialContent?: string; title: string;
  labels?: [string, string]; onChange: (text: string) => void;
  onLoad?: (snapshot: TextSnapshot) => void; loadSnapshot?: () => Promise<TextSnapshot & { left?: string }>;
  saveStatus?: string; saveError?: string;
  initialEdge?: "first" | "last"; onBoundary?: (direction: number) => void; navigationBusy?: boolean; unavailableDirections?: ReadonlySet<number>;
}) {
  const { splitContainerRef, splitStyle, splitHandle } = useDiffSplit();
  const hosts = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const callback = useRef(onChange);
  const editorViews = useRef<EditorView[]>([]);
  const changesRef = useRef<DiffChange[]>([]);
  const [cursorLine, setCursorLine] = useState<number | null>(null);
  const jumping = useRef(false);
  const [changes, setChanges] = useState<DiffChange[]>([]);
  const [selected, setSelected] = useState(-1);
  const [lineCounts, setLineCounts] = useState([1, 1]);
  const selectChange = (index: number) => {
    const change = changesRef.current[index];
    if (!change) return;
    setSelected(index);
    setCursorLine(null);
    jumping.current = true;
    editorViews.current.forEach((view, side) => {
      const line = Math.min(view.state.doc.lines, side ? change.rightLine : change.leftLine);
      const position = view.state.doc.line(line).from;
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "center" }) });
    });
    jumping.current = false;
  };
  callback.current = onChange;
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [diffReady, setDiffReady] = useState(false);
  useEffect(() => {
    let disposed = false;
    let views: EditorView[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let scrolling = false;
    let firstRefresh = true;
    setReady(false); setDiffReady(false); setError("");
    const init = async () => {
      const snapshot = contents ? { content: contents[1] } : (loadSnapshot ? await loadSnapshot() : await fsApi.readFileSnapshot(path, initialContent !== undefined));
      // 保留的编辑只用于右侧，不能替换后端读取的原文与保存校验基线。
      const right = initialContent ?? snapshot.content;
      const left = contents?.[0] ?? ("left" in snapshot ? snapshot.left : undefined);
      if (typeof left !== "string") throw new Error("无法读取对比原文，请重新打开对比。");
      if (disposed) return;
      onLoad?.(snapshot);
      const refresh = async () => {
        const token = ++generation;
        const text = views[1].state.doc.toString();
        try {
          const model = await gitApi.compareText(views[0].state.doc.toString(), text);
          if (disposed || token !== generation) return;
          const { rows, changes: blocks } = model;
          changesRef.current = blocks; setChanges(blocks);
          setLineCounts(views.map(view => view.state.doc.lines));
          views.forEach((view, index) => {
            const decorations: Range<Decoration>[] = [];
            for (const row of rows) {
              const cell = index ? row.right : row.left;
              if (!cell?.changed || cell.number > view.state.doc.lines) continue;
              const line = view.state.doc.line(cell.number);
              decorations.push(Decoration.line({ class: index ? "git-diff-added" : "git-diff-removed" }).range(line.from));
              for (const { from, to } of cell.inlineChanges ?? []) {
                if (to <= line.length) decorations.push(inlineHighlight.range(line.from + from, line.from + to));
              }
            }
            view.dispatch({ effects: highlights[index].reconfigure(EditorView.decorations.of(Decoration.set(decorations, true))) });
          });
          if (firstRefresh) {
            firstRefresh = false;
            if (initialEdge && blocks.length) selectChange(initialEdge === "last" ? blocks.length - 1 : 0);
          } else {
            setSelected(-1);
          }
          setError("");
          setDiffReady(true);
        } catch (e) { if (!disposed && token === generation) setError(String(e)); }
      };
      const highlights = [new Compartment(), new Compartment()];
      views = [left, right].map((doc, index) => new EditorView({
        parent: hosts[index].current!,
        state: EditorState.create({ doc, extensions: [
          lineNumbers(), drawSelection(), history(), search({ top: true }),
          EditorState.phrases.of({
            "next": "下一个",
            "previous": "上一个",
            "all": "全部",
            "match case": "区分大小写",
            "regexp": "正则表达式",
            "by word": "全词匹配",
            "replace": "替换",
            "replace all": "全部替换",
            "close": "关闭",
            "Find": "查找",
            "Replace": "替换为",
          }),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab, { key: "Mod-f", run: openSearchPanel }, ...searchKeymap]),
          EditorState.readOnly.of(index === 0), EditorView.editable.of(index === 1),
          EditorView.contentAttributes.of(index
            ? { "aria-label": "更改后内容（可编辑）" }
            : { "aria-label": "原始内容（只读）", tabindex: "0", "data-allow-text-selection": "true" }),
          highlights[index].of([]),
          EditorView.theme({ "&": { height: "100%", fontSize: "var(--ide-font-ui-sm)", backgroundColor: "var(--ide-bg)", color: "var(--ide-text)" },
            "&.cm-focused": { outline: "none" },
            ".cm-scroller": { overflow: "auto", fontFamily: "var(--ide-font-mono)" },
            ".cm-content": { minHeight: "100%" },
            ".cm-gutters": { backgroundColor: "var(--ide-bg)", color: "var(--ide-text-subtle)", borderRight: "1px solid var(--ide-border)" },
            ".cm-cursor": { borderLeftColor: "var(--ide-link)" },
            "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "var(--ide-diff-selection-bg)" },
          }),
          EditorView.domEventHandlers({ scroll: (_event, view) => {
            if (scrolling) return;
            const other = views[1 - index];
            if (other && other.scrollDOM.scrollTop !== view.scrollDOM.scrollTop) { scrolling = true; other.scrollDOM.scrollTop = view.scrollDOM.scrollTop; scrolling = false; }
          } }),
          EditorView.updateListener.of(update => {
            if (index && update.selectionSet && !jumping.current) {
              setCursorLine(update.state.doc.lineAt(update.state.selection.main.head).number);
              setSelected(-1);
            }
            if (!index || !update.docChanged) return;
            generation++;
            setDiffReady(false);
            callback.current(update.state.doc.toString());
            clearTimeout(timer); timer = setTimeout(() => void refresh(), 180);
          }),
        ] }),
      }));
      editorViews.current = views;
      setReady(true);
      void refresh();
    };
    void init().catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; clearTimeout(timer); views.forEach(view => view.destroy()); editorViews.current = []; };
    // 每个比较独立拥有编辑器状态，输入时不得重建它或重置撤销与选区。
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 比较编辑器按路径持有独立状态，其他参数是初始化快照，变化时重建会丢失未保存编辑。
  }, [path]);
  const getJump = (direction: number) => {
    if (!ready || !diffReady || error || navigationBusy) return;
    const target = cursorLine !== null ? (direction > 0 ? changes.findIndex(block => block.rightLine > cursorLine)
      : changes.reduce((found, block, index) => block.rightLine < cursorLine ? index : found, -1))
      : selected < 0 ? (direction > 0 ? 0 : changes.length - 1) : selected + direction;
    if (target >= 0 && target < changes.length) return () => selectChange(target);
    if (onBoundary && !unavailableDirections?.has(direction)) return () => onBoundary(direction);
  };
  const previous = getJump(-1);
  const next = getJump(1);
  return <div ref={splitContainerRef} tabIndex={-1} style={splitStyle} className="git-diff-editor outline-none focus:outline-none" onKeyDown={event => {
    if (event.key === "F7" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault(); event.stopPropagation(); (event.shiftKey ? previous : next)?.();
    }
  }}>
    <div className="workspace-toolbar git-diff-toolbar">
      <span className="truncate">{title}</span>
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-ide-text-secondary">{selected < 0 ? changes.length : `${selected + 1}/${changes.length}`} 处差异</span>
        <button disabled={!previous} onClick={previous} title={previous ? "上一处差异" : undefined} aria-label="上一处差异">↑</button>
        <button disabled={!next} onClick={next} title={next ? "下一处差异" : undefined} aria-label="下一处差异">↓</button>
        <span>左侧只读 · 右侧可编辑</span>
      </div>
    </div>
    <div className="git-diff-headings"><span>{labels?.[0] ?? "暂存区 · 修改前"}</span><span>{labels?.[1] ?? "工作区 · 修改后"}</span></div>
    {ready && !saveError && saveStatus && <div role="status" className="shrink-0 px-3 py-1 text-ui-sm/4 text-ide-text-secondary">{saveStatus}</div>}
    {saveError && <div role="alert" className="shrink-0 px-3 py-1 text-ui-sm/4 text-ide-status-red">自动保存失败：{saveError}</div>}
    {error && <div role="alert" className="p-2 text-ui-title text-ide-status-red">{error}</div>}
    {!ready && !error && <div className="p-2 text-ui-title">正在加载…</div>}
    <div className="git-diff-panes">{hosts.map((ref, i) => <div key={i} className="git-diff-side">
      <div ref={ref} className="min-w-0 h-full flex-1" />
      <DiffOverview selected={selected} onSelect={selectChange} marks={changes.map(change => ({
        top: ((i ? change.rightLine : change.leftLine) - 1) / lineCounts[i],
        height: Math.max(1, i ? change.rightCount : change.leftCount) / lineCounts[i], kind: change.kind,
      }))} />
    </div>)}{splitHandle}</div>
  </div>;
}
