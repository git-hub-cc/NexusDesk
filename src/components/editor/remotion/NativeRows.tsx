import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isolateHistory } from "@codemirror/commands";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { showError } from "@/utils/dialogs";
import { samePath } from "@/utils/paths";
import { linkEditors } from "../markdown/dragLink";
import type { createService, NativeRow, NativeSource, NativeText } from "./service";

type Service = ReturnType<typeof createService>;
type Pane = "left" | "right";
type PreviewHit = { index?: number; textId: string; source: NativeText };

async function openSource(
  location: NativeSource,
  previewPane: Pane,
  patch?: { source: string; from: number; to: number; insert: string },
) {
  const { path, line, column } = location;
  const pane = previewPane === "left" ? "right" : "left";
  if (!(await openWorkspaceFile(path, { pane }))) {
    if (patch) throw Error("未能打开源码");
    return;
  }
  const opened = useWorkspaceStore.getState();
  if (!opened.isSplitMode && pane === "right" && opened.activeRightTabId) {
    opened.splitRight(opened.activeRightTabId, "right");
  }
  useWorkspaceStore.setState({ focusedPane: pane, editorJump: { path, line, column, pane } });
  if (!patch) return;
  // 等待目标标签页的 CodeMirror 挂载，保留编辑历史和工作区的版本冲突检查。
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const state = useWorkspaceStore.getState();
    const tab = (pane === "left" ? state.leftTabs : state.rightTabs).find(
      (t) => t.id === (pane === "left" ? state.activeLeftTabId : state.activeRightTabId),
    );
    if (!tab || !samePath(tab.path, path) || tab.readOnly || tab.encodingError || tab.formatChanging || tab.saveError)
      throw Error("源码不可编辑或标签页已切换");
    for (const [view, getTab] of linkEditors) {
      if (getTab() !== tab) continue;
      if (view.state.readOnly || view.state.doc.toString() !== patch.source)
        throw Error("编辑器内容已变化，请先保存源码并等待预览更新");
      const { from, to, insert } = patch;
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from, head: from + insert.length },
        annotations: isolateHistory.of("full"),
        scrollIntoView: true,
      });
      view.focus();
      await flushPendingWrites();
      return;
    }
  }
  throw Error("未能连接源码编辑器，未写入修改");
}

export function NativeRows({
  api,
  data,
  pane,
  scale,
  seek,
  readOnly,
  previewHit,
  previewHost,
}: {
  api: Service;
  data: { rows: NativeRow[]; revision: string };
  pane: Pane;
  scale: number;
  seek: (frame: number) => void;
  readOnly?: boolean;
  previewHit?: PreviewHit;
  previewHost: HTMLElement | null;
}) {
  const [selection, setSelection] = useState<{ index: number; previewHit?: PreviewHit }>({ index: 0 });
  const [collapsed, setCollapsed] = useState<number[]>([]);
  const drag = useRef<{ pointer: number; x: number; field: string; revision: string; scale: number } | null>(null);
  const writing = useRef(false);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const fromPreview = previewHit !== selection.previewHit ? previewHit : undefined;
  const index = fromPreview?.index ?? selection.index;
  const selected = data.rows[index] ?? data.rows[0];
  useEffect(() => {
    if (fromPreview && previewHost) textInput.current?.focus();
  }, [fromPreview, previewHost]);
  if (!selected) return <div className="px-2">未找到项目内源码</div>;
  const locate = (row: NativeRow) => void openSource(row, pane).catch((reason) => showError(String(reason)));
  const apply = async (location: NativeSource, field: string, value: number | string,
    target: { index: number } | { textId: string }) => {
    if (readOnly || writing.current) return;
    writing.current = true;
    try {
      const { patch } = await api.request({ action: "patch", revision: data.revision, ...target, field, value });
      if (patch) await openSource(location, pane, patch);
    } catch (reason) {
      showError(String(reason));
    } finally {
      writing.current = false;
    }
  };
  const ancestors = new Set<number>();
  if (fromPreview?.index !== undefined) {
    let depth = selected.depth;
    for (let i = index - 1; i >= 0 && depth > 0; i--) {
      if (data.rows[i].depth >= depth) continue;
      depth = data.rows[i].depth;
      ancestors.add(i);
    }
  }
  const visibleCollapsed = fromPreview ? collapsed.filter((i) => !ancestors.has(i)) : collapsed;
  const setIndex = (next: number) => {
    if (fromPreview) setCollapsed(visibleCollapsed);
    setSelection({ index: next, previewHit });
  };
  const inPreview = fromPreview && previewHost;
  const editingText = fromPreview?.source ?? selected.text;
  const textForm = editingText && !readOnly && (
    <form
      key={data.revision + ":" + (fromPreview?.textId ?? index)}
      className={"flex flex-wrap items-center gap-2" + (inPreview
        ? " pointer-events-auto border-t border-ide-panel-border bg-ide-bg p-2" : "")}
      onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("text"));
        if (value !== editingText.value) {
          if (fromPreview) void apply(fromPreview.source, "text", value, { textId: fromPreview.textId });
          else void apply(selected, "text", value, { index });
        }
      }}
      onKeyDown={(event) => {
        if (inPreview && event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          setIndex(index);
        }
      }}
    >
      <label className="flex items-center gap-1">
        文字
        <textarea ref={textInput} className="ide-control" name="text" rows={2} defaultValue={editingText.value} />
      </label>
      <button>写入源码</button>
      {inPreview && <button type="button" onClick={() => setIndex(index)}>关闭</button>}
      <span className="text-ide-text-muted">修改会影响引用此源码的合成</span>
    </form>
  );
  let hiddenBelow = Infinity;
  return (
    <>
      {inPreview && textForm && createPortal(textForm, inPreview)}
      <div className="sticky left-0 top-0 z-10 w-fit flex items-center gap-2 px-2 py-1 bg-ide-bg" key={data.revision + ":" + index}>
        <button title={selected.path} onClick={() => locate(selected)}>
          打开源码 · {selected.path.split(/[\\/]/).pop()}:{selected.line}
        </button>
        {selected.text?.id && !readOnly ? (
          !inPreview && textForm
        ) : selected.dynamic ? (
          <span>动态片段 · 范围仅供参考 · 只读</span>
        ) : !readOnly && (
          Object.entries(selected.fields).map(([field, value]) => (
            <form
              key={field}
              className="flex gap-1 items-center"
              onSubmit={(event) => {
                event.preventDefault();
                const next = Number(new FormData(event.currentTarget).get("value"));
                  if (next !== value) void apply(selected, field, next, { index });
              }}
            >
              <label>
                {field}{" "}
                <input
                  className="ide-control w-20"
                  name="value"
                  type="number"
                  required
                  step="any"
                  defaultValue={value}
                />
              </label>
              <button title="修改源码中的数值，影响所有引用它的合成">写入源码</button>
            </form>
          ))
        )}
      </div>
      {data.rows.map((row, i) => {
        if (row.depth > hiddenBelow) return null;
        const folded = visibleCollapsed.includes(i);
        hiddenBelow = folded ? row.depth : Infinity;
        const title = row.path + ":" + row.line + ":" + row.column + " · " + row.kind + " · " + row.label;
        const moveField = readOnly ? undefined : ["from", "offset"].find((field) => field in row.fields);
        const length = row.end === null ? 0 : row.end - row.from;
        const begin = (event: React.PointerEvent, field?: string) => {
          if (!field || event.button !== 0) return;
          drag.current = { pointer: event.pointerId, x: event.clientX, field, revision: data.revision, scale };
          event.currentTarget.setPointerCapture(event.pointerId);
          setIndex(i);
        };
        const finish = (event: React.PointerEvent) => {
          const operation = drag.current;
          if (!operation || operation.pointer !== event.pointerId) return;
          drag.current = null;
          if (operation.revision !== data.revision) return;
          const delta = Math.round((event.clientX - operation.x) / operation.scale);
          if (delta) void apply(row, operation.field, row.fields[operation.field] + delta, { index: row.index });
        };
        return (
          <div key={i} className="rm-spacer relative flex border-t border-ide-panel-border">
            <div className="rm-label" style={{ paddingLeft: Math.min(row.depth, 6) + "em" }}>
              {data.rows[i + 1]?.depth > row.depth && (
                <button
                  aria-expanded={!folded}
                  onClick={() => {
                    setIndex(index);
                    setCollapsed(folded ? visibleCollapsed.filter((v) => v !== i) : [...visibleCollapsed, i]);
                  }}
                >
                  {folded ? "▸" : "▾"}
                </button>
              )}
              <button className="truncate" title={title} onClick={() => locate(row)}>
                {row.kind} · {row.line} 行 ↗
              </button>
            </div>
            <div className="relative flex-1">
              <button
                className="rm-clip justify-start"
                data-kind={row.kind.includes("Audio") ? "audio" : "video"}
                data-selected={index === i}
                title={title + " · 双击打开源码"}
                style={{ left: row.from * scale, width: row.end === null ? "10rem" : Math.max(4, length * scale) }}
                onClick={() => {
                  setIndex(i);
                  seek(row.from);
                }}
                onDoubleClick={() => locate(row)}
                onPointerDown={(event) => begin(event, moveField)}
                onPointerUp={finish}
                onPointerCancel={() => { drag.current = null; }}
              >
                <span className="truncate">
                  {row.dynamic ? "动态 · " : ""}
                  {row.label}
                </span>
              </button>
              {!readOnly && "durationInFrames" in row.fields && row.end !== null && (
                <button
                  className="absolute inset-y-0 w-2 cursor-ew-resize touch-none text-ide-text-muted"
                  aria-label={`拖动调整 ${row.label} 的时长`}
                  title="拖动调整时长"
                  style={{ left: row.from * scale + Math.max(0, length * scale - 8) }}
                  onPointerDown={(event) => begin(event, "durationInFrames")}
                  onPointerUp={finish}
                  onPointerCancel={() => { drag.current = null; }}
                >⋮</button>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}
