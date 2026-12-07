import { FileIcon } from "@/components/explorer/FileIcon";
import { openMarkdownFileLink } from "@/utils/markdownFileLink";
import { isWithinPath, normalizePath, pathName } from "@/utils/paths";

export function RelatedFileCard({ path, root, label, anchor, pane, onError }: {
  path: string;
  root: string | null;
  label?: string;
  anchor?: string;
  pane: "left" | "right";
  onError: (message: string) => void;
}) {
  const filename = pathName(path);
  const normalized = normalizePath(path);
  const relative = root && isWithinPath(path, root)
    ? normalized.slice(normalizePath(root).length).replace(/^\//, "") || filename
    : normalized;
  const suffix = anchor ? "#" + anchor : "";
  return <button type="button" title={normalized + suffix}
    className="nodrag nopan nowheel flex h-[42px] w-full items-center gap-2 rounded-sm border border-ide-panel-border bg-ide-panel-bg px-2 text-left hover:border-ide-accent focus-visible:outline focus-visible:outline-1 focus-visible:outline-ide-accent"
    onDoubleClick={event => event.stopPropagation()}
    onKeyDown={event => { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }}
    onClick={event => {
      event.stopPropagation();
      onError("");
      void openMarkdownFileLink(path, pane).catch(error => onError("打开关联文件失败：" + String(error)));
    }}>
    <FileIcon name={filename} />
    <span className="min-w-0">
      <span className="block truncate text-ui-sm/4 leading-4 text-ide-text-primary">{label || filename}</span>
      <span className="block truncate text-ui-xs leading-4 text-ide-text-secondary">{relative + suffix}</span>
    </span>
  </button>;
}
