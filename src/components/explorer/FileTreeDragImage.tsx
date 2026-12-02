import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { pathKey, pathName, pathTitles } from "@/utils/paths";
import { FileIcon } from "./FileIcon";

export function setFileTreeDragImage(
  dataTransfer: DataTransfer,
  selection: readonly { path: string; file: boolean }[],
  sourcePath: string,
) {
  const visibleEntries = [
    ...selection.filter(entry => entry.path === sourcePath),
    ...selection.filter(entry => entry.path !== sourcePath),
  ].slice(0, 5);
  const titles = pathTitles(visibleEntries.map(entry => entry.path));
  const remaining = selection.length - visibleEntries.length;
  const preview = document.createElement("div");
  preview.className = "pointer-events-none fixed left-0 top-0 z-[9999] p-2";
  preview.setAttribute("aria-hidden", "true");
  document.body.append(preview);
  const root = createRoot(preview);

  // 浏览器在 dragstart 结束时截取预览，下一帧再移除临时节点。
  flushSync(() => root.render(
    <div className="w-60 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border border-[var(--ide-control-border)] bg-ide-panel-bg text-[13px] text-[var(--ide-control-fg)] shadow-lg shadow-black/50">
      <div className="flex items-center justify-between border-b border-ide-panel-border bg-ide-tab-active-bg px-3 py-1.5 text-xs font-medium">
        <span>拖拽项目</span>
        <span className="rounded-full bg-ide-selection px-2 py-0.5 tabular-nums text-white">{selection.length}</span>
      </div>
      <ul className="space-y-0.5 p-1.5">
        {visibleEntries.map(entry => (
          <li key={entry.path} className={`flex items-center gap-2 rounded px-2 py-1 ${entry.path === sourcePath ? "bg-ide-tree-hover" : ""}`}>
            <FileIcon name={pathName(entry.path)} directory={!entry.file} />
            <span className="truncate">{titles.get(pathKey(entry.path))}</span>
          </li>
        ))}
      </ul>
      {remaining > 0 && <div className="border-t border-ide-panel-border px-3 py-1.5 text-xs text-ide-fg">还有 {remaining} 项</div>}
    </div>,
  ));
  requestAnimationFrame(() => {
    root.unmount();
    preview.remove();
  });
  dataTransfer.setDragImage(preview, 0, 0);
}
