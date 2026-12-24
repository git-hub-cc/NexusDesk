import { FileIcon } from "@/components/explorer/FileIcon";
import { openMarkdownFileLink } from "@/features/markdown/utils/markdownFileLink";
import { isWithinPath, normalizePath, pathName } from "@/utils/paths";

export function RelatedFileCard({ path, root, label, anchor, missing, pane, onError }: {
  path: string;
  root: string | null;
  label?: string;
  anchor?: string;
  missing: boolean;
  pane: "left" | "right";
  onError: (message: string) => void;
}) {
  const filename = pathName(path);
  const normalized = normalizePath(path);
  const relative = root && isWithinPath(path, root)
    ? normalized.slice(normalizePath(root).length).replace(/^\//, "") || filename
    : normalized;
  const suffix = anchor ? "#" + anchor : "";
  const target = normalized + suffix;
  return <button type="button" title={missing ? `文件不存在：${target}` : target}
    aria-label={missing ? `${label || filename}，文件不存在，${target}` : undefined}
    className={`nodrag nopan nowheel flex h-[42px] w-full items-center gap-2 rounded-sm border bg-ide-panel-bg px-2 text-left hover:border-ide-accent focus-visible:outline focus-visible:outline-1 focus-visible:outline-ide-accent ${missing ? "border-ide-border-subtle" : "border-ide-panel-border"}`}
    onDoubleClick={event => event.stopPropagation()}
    onKeyDown={event => { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }}
    onClick={event => {
      event.stopPropagation();
      onError("");
      void openMarkdownFileLink(path, pane).catch(error => onError("打开关联文件失败：" + String(error)));
    }}>
    <FileIcon name={filename} ignored={missing} />
    <span className="min-w-0">
      <span className={`block truncate text-ui-sm/4 leading-4 ${missing ? "text-ide-text-muted" : "text-ide-text-primary"}`}>{label || filename}</span>
      <span className={`block truncate text-ui-xs leading-4 ${missing ? "text-ide-text-muted" : "text-ide-text-secondary"}`}>{relative + suffix}</span>
    </span>
  </button>;
}
