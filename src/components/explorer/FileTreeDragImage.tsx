import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { pathKey, pathName, pathTitles } from "@/utils/paths";
import { FileIcon } from "./FileIcon";

function mountFileTreeDragImage(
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
  preview.className = "pointer-events-none fixed left-0 top-0 z-file-drag-preview p-2";
  preview.setAttribute("aria-hidden", "true");
  document.body.append(preview);
  const root = createRoot(preview);

  flushSync(() => root.render(
    <div className="w-60 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border border-ide-control-border bg-ide-panel-bg text-ui-base text-ide-control-fg shadow-popover">
      <div className="flex items-center justify-between border-b border-ide-panel-border bg-ide-tab-active-bg px-3 py-1.5 text-ui-sm/4 font-medium">
        <span>拖拽项目</span>
        <span className="rounded-full bg-ide-selection px-2 py-0.5 tabular-nums text-ide-text-on-accent">{selection.length}</span>
      </div>
      <ul className="space-y-0.5 p-1.5">
        {visibleEntries.map(entry => (
          <li key={entry.path} className={`flex items-center gap-2 rounded-sm px-2 py-1 ${entry.path === sourcePath ? "bg-ide-tree-hover" : ""}`}>
            <FileIcon name={pathName(entry.path)} directory={!entry.file} />
            <span className="truncate">{titles.get(pathKey(entry.path))}</span>
          </li>
        ))}
      </ul>
      {remaining > 0 && <div className="border-t border-ide-panel-border px-3 py-1.5 text-ui-sm/4 text-ide-fg">还有 {remaining} 项</div>}
    </div>,
  ));
  const remove = () => {
    root.unmount();
    preview.remove();
  };
  return { preview, remove };
}

export function setFileTreeDragImage(
  dataTransfer: DataTransfer,
  selection: readonly { path: string; file: boolean }[],
  sourcePath: string,
) {
  const { preview, remove } = mountFileTreeDragImage(selection, sourcePath);
  // 浏览器在 dragstart 结束时截取预览，下一帧再移除临时节点。
  requestAnimationFrame(remove);
  dataTransfer.setDragImage(preview, 0, 0);
}

export async function renderFileTreeDragImage(
  selection: readonly { path: string; file: boolean }[],
  sourcePath: string,
) {
  const { preview, remove } = mountFileTreeDragImage(selection, sourcePath);
  let markup: string;
  let width: number;
  let height: number;
  try {
    const bounds = preview.getBoundingClientRect();
    width = Math.ceil(bounds.width);
    height = Math.ceil(bounds.height);
    const clone = preview.cloneNode(true) as HTMLDivElement;
    const originals = [preview, ...preview.querySelectorAll("*")];
    const copies = [clone, ...clone.querySelectorAll<HTMLElement | SVGElement>("*")];
    originals.forEach((node, index) => {
      const computed = getComputedStyle(node);
      for (const property of computed) {
        if (!property.startsWith("--")) copies[index].style.setProperty(property, computed.getPropertyValue(property));
      }
    });
    clone.style.position = "static";
    markup = new XMLSerializer().serializeToString(clone);
  } finally {
    remove();
  }

  const scale = Math.min(window.devicePixelRatio, 4);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建拖放预览画布");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}
