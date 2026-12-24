import { observeElementSize } from "@/utils/elementSize";
import { useElementSize } from "@/hooks/useElementSize";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { gitApi, type DiffModel } from "@/utils/api";
import { ChevronUp, ChevronDown } from "lucide-react";
import { DiffOverview } from "./DiffOverview";
import { useDiffSplit } from "./useDiffSplit";

const diffHunkHeight = 26;
const diffHunkStyle = { height: diffHunkHeight };

export function GitDiffEditor({ patch, title, staged, labels, contents, initialEdge, onBoundary, navigationBusy }: { patch: string; title: string; staged: boolean; labels?: [string, string]; contents?: [string, string]; initialEdge?: "first" | "last"; onBoundary?: (direction: number) => void; navigationBusy?: boolean }) {
  const { splitContainerRef, splitStyle, splitHandle } = useDiffSplit();
  const [measureDiffLine, { height: diffLineHeight }] = useElementSize();
  const [model, setModel] = useState<DiffModel>({ rows: [], changes: [], binary: false });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const ready = !loading && diffLineHeight > 0;
  useEffect(() => {
    let disposed = false;
    setLoading(true); setError(""); setSelected(-1);
    const request = contents ? gitApi.compareText(...contents) : gitApi.analyzePatch(patch);
    void request.then(result => { if (!disposed) setModel(result); })
      .catch(error => { if (!disposed) setError(String(error)); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [patch, contents]);
  const { rows, changes, binary } = model;
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  useEffect(() => {
    if (!left.current) return;
    return observeElementSize(left.current, size => setViewport(v => ({ ...v, height: size.height })));
  }, [ready, rows.length]);
  const offsets = useMemo(() => {
    const result = [0];
    for (const row of rows) result.push(result[result.length - 1] + (row.heading ? diffHunkHeight : diffLineHeight));
    return result;
  }, [diffLineHeight, rows]);
  const locate = (offset: number) => {
    let low = 0, high = rows.length;
    while (low < high) { const middle = (low + high) >>> 1; if (offsets[middle] < offset) low = middle + 1; else high = middle; }
    return low;
  };
  const start = Math.max(0, locate(viewport.top) - 20);
  const end = Math.min(rows.length, locate(viewport.top + viewport.height) + 20);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(-1);

  const getLeftOffset = (rowIndex: number) => offsets[rowIndex] ?? 0;
  const selectChange = useCallback((index: number) => {
    const change = changes[index];
    if (!change) return;
    setSelected(index);
    for (const pane of [left.current, right.current]) {
      if (pane) pane.scrollTop = Math.max(0, (offsets[change.start] ?? 0) - pane.clientHeight / 2 + diffLineHeight);
    }
  }, [changes, diffLineHeight, offsets]);
  useEffect(() => {
    if (ready && initialEdge && changes.length) selectChange(initialEdge === "last" ? changes.length - 1 : 0);
  }, [initialEdge, changes, ready, selectChange]);
  const jumpToDiff = (direction: number) => {
    if (navigationBusy || !ready) return;
    const target = selected < 0 ? (direction > 0 ? 0 : changes.length - 1) : selected + direction;
    if (target < 0 || target >= changes.length) { onBoundary?.(direction); return; }
    selectChange(target);
  };

  return <div ref={splitContainerRef} tabIndex={-1} style={splitStyle} className="git-diff-editor outline-none focus:outline-none" aria-label="Git 双栏差异" onKeyDown={event => {
    if (event.key === "F7" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault(); event.stopPropagation(); jumpToDiff(event.shiftKey ? -1 : 1);
    }
  }}>
    <div ref={measureDiffLine} aria-hidden="true" className="git-diff-line invisible absolute w-px" />
    <div className="workspace-toolbar git-diff-toolbar">
      <span className="truncate">{title}</span>
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-1">
          <span className="text-ide-text-secondary">{selected < 0 ? changes.length : `${selected + 1}/${changes.length}`} 处差异</span>
          <button disabled={navigationBusy || (!onBoundary && (!changes.length || selected === 0))} onClick={() => jumpToDiff(-1)} className="p-1 enabled:hover:bg-ide-hover rounded-sm text-ide-text-secondary enabled:hover:text-ide-text-on-accent" title="上一处差异（文件开头继续查看上一文件）" aria-label="上一处差异"><ChevronUp size={14} /></button>
          <button disabled={navigationBusy || (!onBoundary && (!changes.length || selected === changes.length - 1))} onClick={() => jumpToDiff(1)} className="p-1 enabled:hover:bg-ide-hover rounded-sm text-ide-text-secondary enabled:hover:text-ide-text-on-accent" title="下一处差异（文件末尾继续查看下一文件）" aria-label="下一处差异"><ChevronDown size={14} /></button>
        </div>
        <span className="shrink-0 text-ide-text-secondary">只读 · 左右同步滚动</span>
      </div>
    </div>
    <div className="git-diff-headings"><span>{labels?.[0] ?? (staged ? "HEAD · 提交前" : "暂存区 · 修改前")}</span><span>{labels?.[1] ?? (staged ? "暂存区 · 即将提交" : "工作区 · 修改后")}</span></div>
    {error ? <div role="alert" className="p-4 text-ide-status-red">{error}</div> : !ready ? <div role="status" className="p-4">正在加载差异…</div> : !rows.length ? <div className="p-4 text-ui-title text-ide-text-secondary">{binary ? "二进制文件已更改，无法显示文本对比。" : patch ? "文件属性已更改，无文本差异。" : "没有文本差异。"}</div> :
      <div className="git-diff-panes">
        {(["left", "right"] as const).map(side => <div key={side} className="git-diff-side"><div ref={side === "left" ? left : right} className="git-diff-pane outline-none" data-allow-text-selection tabIndex={0} aria-label={side === "left" ? "原始内容" : "更改后内容"} onScroll={e => {
          const top = e.currentTarget.scrollTop;
          setViewport(v => ({ ...v, top }));
          const other = side === "left" ? right.current : left.current;
          if (other && other.scrollTop !== e.currentTarget.scrollTop) other.scrollTop = e.currentTarget.scrollTop;
        }}>
          <div className="git-diff-lines" style={{ paddingTop: offsets[start], paddingBottom: offsets[rows.length] - offsets[end] }}>{rows.slice(start, end).map((row, localIndex) => {
            const i = start + localIndex;
            const cell = row[side];
            return row.heading ? <div key={i} className="git-diff-hunk" style={diffHunkStyle} title={row.heading}>{row.heading}</div> :
              <div key={i} className={`git-diff-line ${selected >= 0 && i >= changes[selected]?.start && i <= changes[selected]?.end ? "git-diff-current " : ""}${!cell ? "git-diff-placeholder" : cell.changed ? side === "left" ? "git-diff-removed" : "git-diff-added" : ""}`}>
                <span className="git-diff-number">{cell?.number}</span>
                <span className="git-diff-marker">{cell?.changed ? side === "left" ? "−" : "+" : ""}</span>
                <code>
                  {cell?.inlineChanges?.map(({ from, to }, index, ranges) => <Fragment key={from}>
                    {cell.text.slice(ranges[index - 1]?.to ?? 0, from)}
                    <span className="git-diff-inline">{cell.text.slice(from, to)}</span>
                  </Fragment>)}
                  {cell ? cell.text.slice(cell.inlineChanges?.at(-1)?.to ?? 0) : " "}
                </code>
                {cell?.noNewline && <span className="text-ide-text-muted" title="文件末尾无换行"> ⏎̸</span>}
              </div>;
          })}</div>
        </div><DiffOverview selected={selected} onSelect={selectChange} marks={changes.map(change => ({ top: (offsets[change.start] ?? 0) / Math.max(1, getLeftOffset(rows.length)), height: (getLeftOffset(change.end + 1) - (offsets[change.start] ?? 0)) / Math.max(1, getLeftOffset(rows.length)), kind: change.kind }))} /></div>)}
        {splitHandle}
      </div>}
  </div>;
}
