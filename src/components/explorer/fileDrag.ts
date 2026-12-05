import { useEffect, useState, type DragEvent } from "react";
import { parseDroppedPaths } from "@/utils/jsonTypes";
import { pathKey } from "@/utils/paths";
import { setFileTreeDragImage } from "./FileTreeDragImage";

const physicalFileType = "application/x-nexusdesk-file";
const fileListType = "application/x-nexusdesk-files";
const linkedFileType = "application/x-nexusdesk-logical-file";

type DragEntry = { path: string; file: boolean; category?: string };
type DragSource = "physical" | "logical" | "graph";
type FileDrag = { source: DragSource; entries: DragEntry[] };

let activeDrag: FileDrag | null = null;
let stopTracking: (() => void) | undefined;

export function fileDragKind(data: DataTransfer): "physical" | "linked" | null {
  if (data.types.includes(linkedFileType)) return "linked";
  if (data.types.includes(fileListType) || data.types.includes(physicalFileType)) return "physical";
  return null;
}

export function readFileDrag(data: DataTransfer): string[] {
  const paths = parseDroppedPaths(data.getData(fileListType));
  const single = data.getData(linkedFileType) || data.getData(physicalFileType);
  return paths ?? (single ? [single] : []);
}

export function currentFileDrag(data: DataTransfer) {
  const kind = activeDrag?.source === "physical" ? "physical" : "linked";
  return fileDragKind(data) === kind ? activeDrag : null;
}

export function graphDragEntries(drag: FileDrag | null) {
  return drag?.source === "graph"
    ? drag.entries.flatMap(({ category, path }) => category === undefined ? [] : [{ category, path }])
    : [];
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
  data.setData(source === "physical" ? physicalFileType : linkedFileType, entry.path);
  if (source === "physical" || paths.length > 1) data.setData(fileListType, JSON.stringify(paths));
  data.effectAllowed = "all";
  setFileTreeDragImage(data, preview, entry.path);

  stopTracking?.();
  activeDrag = { source, entries };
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

export const fileDropHighlight = "bg-sky-500/30 ring-1 ring-inset ring-sky-400/70";

export function useFileDropTarget() {
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    const listeners = new AbortController();
    const clear = () => setTarget(null);
    window.addEventListener("drop", clear, { capture: true, signal: listeners.signal });
    window.addEventListener("dragend", clear, { capture: true, signal: listeners.signal });
    return () => listeners.abort();
  }, []);

  return {
    target,
    over(event: DragEvent, effect: DataTransfer["dropEffect"], highlight: string | null = null) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = effect;
      setTarget(highlight);
    },
    leave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
        setTarget(null);
      }
    },
  };
}
