import { useEffect, useState } from "react";
import { isolateHistory } from "@codemirror/commands";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { showError } from "@/utils/dialogs";
import { samePath } from "@/utils/paths";
import { linkEditors } from "../markdown/dragLink";
import type { createService, NativeRow } from "./service";
import type { Info } from "./timeline";

type Service = ReturnType<typeof createService>;
type Pane = "left" | "right";

async function openSource(
  row: NativeRow,
  pane: Pane,
  patch?: { source: string; from: number; to: number; insert: string },
) {
  const { path, line, column } = row;
  if (!(await openWorkspaceFile(path, { pane }))) return;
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
      return;
    }
  }
  throw Error("未能连接源码编辑器，未写入修改");
}

export function NativeRows({
  api,
  info,
  pane,
  scale,
  seek,
}: {
  api: Service;
  info: Info;
  pane: Pane;
  scale: number;
  seek: (value: number) => void;
}) {
  const [data, setData] = useState<{ rows: NativeRow[]; revision: string }>();
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const [collapsed, setCollapsed] = useState<number[]>([]);
  useEffect(() => {
    let disposed = false;
    setError("");
    setData(undefined);
    setIndex(0);
    setCollapsed([]);
    api
      .request({ action: "analyze", id: info.id, duration: info.durationInFrames })
      .then(({ rows, revision }) => {
        if (!disposed && rows && revision) setData({ rows, revision });
      })
      .catch((reason) => {
        if (!disposed) setError(String(reason));
      });
    return () => {
      disposed = true;
    };
  }, [api, info]);
  if (error)
    return (
      <div role="alert" className="px-2 text-ide-status-yellow">
        {error}
      </div>
    );
  const selected = data?.rows[index];
  if (!data || !selected) return <div className="px-2">{data ? "未找到项目内源码" : "正在解析源码…"}</div>;
  const locate = (row: NativeRow) => void openSource(row, pane).catch((reason) => showError(String(reason)));
  const apply = async (field: string, value: number) => {
    try {
      const { patch } = await api.request({ action: "patch", revision: data.revision, index, field, value });
      if (patch) await openSource(selected, pane, patch);
    } catch (reason) {
      showError(String(reason));
    }
  };
  let hiddenBelow = Infinity;
  return (
    <>
      <div className="sticky left-0 top-7 z-10 w-fit flex items-center gap-2 px-2 py-1 bg-ide-bg" key={index}>
        <button title={selected.path} onClick={() => locate(selected)}>
          打开源码 · {selected.path.split(/[\\/]/).pop()}:{selected.line}
        </button>
        {selected.dynamic ? (
          <span>动态片段 · 范围仅供参考 · 只读</span>
        ) : (
          Object.entries(selected.fields).map(([field, value]) => (
            <form
              key={field}
              className="flex gap-1 items-center"
              onSubmit={(event) => {
                event.preventDefault();
                const next = Number(new FormData(event.currentTarget).get("value"));
                if (next !== value) void apply(field, next);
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
              <button title="修改该 JSX 属性，影响所有引用该组件的合成">写入源码</button>
            </form>
          ))
        )}
      </div>
      {data.rows.map((row, i) => {
        if (row.depth > hiddenBelow) return null;
        const folded = collapsed.includes(i);
        hiddenBelow = folded ? row.depth : Infinity;
        const title = row.path + ":" + row.line + ":" + row.column + " · " + row.kind + " · " + row.label;
        const select = () => {
          setIndex(i);
          seek(row.from);
        };
        return (
          <div key={i} className="rm-spacer relative flex border-t border-ide-panel-border">
            <div className="rm-label" style={{ paddingLeft: Math.min(row.depth, 6) + "em" }}>
              {data.rows[i + 1]?.depth > row.depth && (
                <button
                  aria-expanded={!folded}
                  onClick={() => setCollapsed(folded ? collapsed.filter((v) => v !== i) : [...collapsed, i])}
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
                style={{ left: row.from * scale, width: Math.max(4, (row.end - row.from) * scale), cursor: "pointer" }}
                onClick={select}
                onDoubleClick={() => locate(row)}
              >
                <span className="truncate">
                  {row.dynamic ? "动态 · " : ""}
                  {row.label}
                </span>
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
}
