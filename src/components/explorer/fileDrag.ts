import { useEffect, useState, type DragEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { showError } from "@/utils/dialogs";
import { parseDroppedPaths } from "@/utils/jsonTypes";
import { pathKey, topLevelPaths } from "@/utils/paths";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { ANDROID_FILE_TYPE, topLevelAndroidPaths } from "@/features/android/utils/androidTransfer";
import { renderFileTreeDragImage, setFileTreeDragImage } from "./FileTreeDragImage";

const physicalFileType = "application/x-nexusdesk-file";
const fileListType = "application/x-nexusdesk-files";
const linkedFileType = "application/x-nexusdesk-logical-file";
const nativeDragType = "application/x-nexusdesk-native-drag";

type DragEntry = { path: string; file: boolean; category?: string };
type DragSource = "physical" | "logical" | "graph";
type FileDrag = { source: DragSource; entries: DragEntry[] };

let activeDrag: FileDrag | null = null;
let stopTracking: (() => void) | undefined;
// WebView2 的 drop 事件可能晚于 Windows 拖放循环返回，使用令牌识别这次落点。
let nativeDrag: { token: string; drag: FileDrag } | null = null;

export function fileDragKind(data: DataTransfer): "physical" | "linked" | null {
  if (data.types.includes(linkedFileType)) return "linked";
  if (data.types.includes(fileListType) || data.types.includes(physicalFileType)) return "physical";
  return null;
}

export function readFileDrag(data: DataTransfer) {
  const list = data.getData(fileListType);
  const paths = parseDroppedPaths(list);
  const single = data.getData(linkedFileType) || data.getData(physicalFileType);
  return { paths: paths ?? (single ? [single] : []), invalidList: !!list && !paths };
}

export function currentFileDrag(data: DataTransfer) {
  if (data.types.includes(nativeDragType)) {
    const token = data.getData(nativeDragType);
    return nativeDrag && (token ? token === nativeDrag.token : activeDrag === nativeDrag.drag)
      ? nativeDrag.drag : null;
  }
  const kind = activeDrag?.source === "physical" ? "physical" : "linked";
  return fileDragKind(data) === kind ? activeDrag : null;
}

export function graphDragEntries(drag: FileDrag | null) {
  return drag?.source === "graph"
    ? drag.entries.flatMap(({ category, path }) => category === undefined ? [] : [{ category, path }])
    : [];
}

function canStartNativeDrag() {
  return isTauri() && navigator.userAgent.includes("Windows");
}

function nativeDragImage(entries: readonly DragEntry[], sourcePath: string) {
  return renderFileTreeDragImage(entries, sourcePath).catch(error => {
    console.warn("无法渲染拖放预览", error);
    return null;
  });
}

export function startAndroidFileDrag(
  event: DragEvent,
  serial: string,
  sourcePath: string,
  selection: readonly DragEntry[],
  reportError: (error: string) => void,
) {
  event.stopPropagation();
  const paths = topLevelAndroidPaths(selection.map(entry => entry.path));
  const roots = new Set(paths);
  const preview = selection.filter(entry => roots.has(entry.path));
  const previewSource = paths.find(path => path === sourcePath || sourcePath.startsWith(`${path}/`)) ?? sourcePath;
  const payload = JSON.stringify({ serial, paths });

  if (canStartNativeDrag() && preview.every(entry => entry.file)) {
    event.preventDefault();
    void (async () => {
      try {
        const image = await nativeDragImage(preview, previewSource);
        await invoke("start_android_file_drag", {
          serial, paths, image, formats: [[ANDROID_FILE_TYPE, payload], [nativeDragType, "android"]],
        });
      } catch (error) {
        reportError(`无法拖出手机文件：${String(error)}`);
      } finally {
        window.dispatchEvent(new Event("nexusdesk-native-drag-end"));
      }
    })();
    return;
  }

  event.dataTransfer.setData(ANDROID_FILE_TYPE, payload);
  event.dataTransfer.effectAllowed = "copyMove";
  setFileTreeDragImage(event.dataTransfer, preview, previewSource);
}

export function startFileDrag(
  event: DragEvent,
  source: DragSource,
  entry: DragEntry,
  selection: readonly DragEntry[],
) {
  event.stopPropagation();
  const entries: DragEntry[] = [];
  const seenEntries = new Set<string>();
  const entriesByPath = new Map<string, DragEntry>();
  for (const item of [entry, ...selection]) {
    const key = pathKey(item.path);
    const entryKey = JSON.stringify([item.category, key]);
    if (seenEntries.has(entryKey)) continue;
    seenEntries.add(entryKey);
    entries.push(item);
    if (!entriesByPath.has(key)) entriesByPath.set(key, item);
  }
  const preview = [...entriesByPath.values()];
  const paths = preview.map(item => item.path);
  const data = event.dataTransfer;
  const formats: [string, string][] = [[source === "physical" ? physicalFileType : linkedFileType, entry.path]];
  if (source === "physical" || paths.length > 1) formats.push([fileListType, JSON.stringify(paths)]);
  stopTracking?.();
  nativeDrag = null;
  const drag = { source, entries };
  activeDrag = drag;
  if (canStartNativeDrag() && paths.every(path => /^(?:[a-z]:[/\\]|[/\\]{2})/i.test(path))) {
    event.preventDefault();
    const token = crypto.randomUUID();
    nativeDrag = { token, drag };
    formats.push([nativeDragType, token]);
    stopTracking = () => {
      if (activeDrag !== drag) return;
      activeDrag = null;
      stopTracking = undefined;
      window.dispatchEvent(new Event("nexusdesk-native-drag-end"));
    };
    const finish = stopTracking;
    const root = useWorkspaceStore.getState().rootPath;
    void (async () => {
      try {
        const [image] = await Promise.all([
          nativeDragImage(preview, entry.path),
          isSnapshot ? undefined : flushPendingWrites(),
        ]);
        if (activeDrag !== drag || useWorkspaceStore.getState().rootPath !== root) return;
        await invoke("start_native_file_drag", { paths: topLevelPaths(paths), formats, image });
      } catch (error) {
        if (activeDrag === drag) showError(`无法拖出文件：${String(error)}`);
      } finally {
        finish();
      }
    })();
    return;
  }
  for (const [format, value] of formats) data.setData(format, value);
  data.effectAllowed = "all";
  setFileTreeDragImage(data, preview, entry.path);

  const listeners = new AbortController();
  const finish = () => {
    listeners.abort();
    if (stopTracking === finish) {
      activeDrag = null;
      stopTracking = undefined;
    }
  };
  stopTracking = finish;
  event.currentTarget.addEventListener("dragend", finish, { signal: listeners.signal });
  window.addEventListener("drop", () => setTimeout(finish, 0), { capture: true, signal: listeners.signal });
}

export const fileDropHighlight = "bg-ide-selection-subtle ring-1 ring-inset ring-ide-link";

export function useFileDropTarget() {
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    const listeners = new AbortController();
    const clear = () => setTarget(null);
    window.addEventListener("drop", clear, { capture: true, signal: listeners.signal });
    window.addEventListener("dragend", clear, { capture: true, signal: listeners.signal });
    window.addEventListener("nexusdesk-native-drag-end", clear, { signal: listeners.signal });
    return () => listeners.abort();
  }, []);

  return {
    target,
    over(event: DragEvent, effect: DataTransfer["dropEffect"], highlight: string | null = null) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = effect !== "none" && event.dataTransfer.types.includes(nativeDragType) ? "copy" : effect;
      setTarget(highlight);
    },
    leave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
        setTarget(null);
      }
    },
  };
}
