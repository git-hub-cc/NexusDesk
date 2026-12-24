import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isRemotePath, uploadLocal } from "@/features/workspace/utils/remote";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { openProject } from "@/features/workspace/utils/openProject";
import { fsApi } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { terminalDropEvent, type TerminalDropDetail } from "@/features/terminal/utils/terminalDrop";
import { isSnapshot } from "@/features/workspace/utils/snapshot";

export function useFileDrop() {
  const [isDragging, setIsDragging] = useState(false);
  const [isTerminalDragging, setIsTerminalDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri() || isSnapshot) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenNative: (() => void) | undefined;
    let pending = Promise.resolve();
    void getCurrentWebview().listen<TerminalDropDetail>("nexusdesk-terminal-native-drop", ({ payload }) => {
      if (!disposed) window.dispatchEvent(new CustomEvent(terminalDropEvent, { detail: payload }));
    }).then(async stop => {
      if (disposed) { stop(); return; }
      unlistenNative = stop;
      await invoke("enable_terminal_file_drop");
    }).catch(cause => {
      if (!disposed) setError(`无法启用终端文件拖拽：${String(cause)}`);
    });

    const openPaths = async (paths: string[]) => {
      const failures: string[] = [];
      const root = useWorkspaceStore.getState().rootPath;
      let directory: string | undefined;
      const files: string[] = [];
      for (const path of new Set(paths)) {
        if (disposed) return;
        try {
          if (isRemotePath(root)) {
            await uploadLocal(path, root);
            await useWorkspaceStore.getState().loadDirectory(root, false, true);
            continue;
          }
          if (await fsApi.isDirectory(path)) {
            if (directory) {
              failures.push(`${path}：一次只能打开一个目录`);
              continue;
            }
            directory = path;
          } else {
            files.push(path);
          }
        } catch (cause) {
          failures.push(`${path}：${String(cause)}`);
        }
      }
      if (disposed) return;
      if (directory) {
        try {
          if (await openProject(directory, { files })) return;
          useWorkspaceStore.getState().setSidebarMode("physical");
        } catch (cause) {
          failures.push(`${directory}：${String(cause)}`);
        }
      }
      for (const file of files) {
        try { await openWorkspaceFile(file, { isCurrent: () => !disposed }); }
        catch (cause) { failures.push(`${file}：${String(cause)}`); }
      }
      if (!disposed) setError(failures.length ? failures.join("\n") : null);
    };

    getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (payload.type === "enter" || payload.type === "over" || payload.type === "drop") {
        const target = document.elementFromPoint(payload.position.x / window.devicePixelRatio, payload.position.y / window.devicePixelRatio);
        const terminalTarget = target?.closest<HTMLElement>("[data-terminal-drop-target]");
        setIsTerminalDragging(Boolean(terminalTarget) && payload.type !== "drop");
        if (target?.closest("[data-graph-root]")) {
          setIsDragging(false);
          if (payload.type === "drop" && useWorkspaceStore.getState().rootPath) {
            window.dispatchEvent(new CustomEvent("nexusdesk-graph-drop", { detail: {
              category: target.closest<HTMLElement>("[data-graph-category]")?.dataset.graphCategory,
              paths: payload.paths,
            } }));
          }
          return;
        }
      }
      if (payload.type !== "drop") setIsDragging(payload.type === "enter" || payload.type === "over");
      if (payload.type === "drop") {
        setError(null);
        const target = document.elementFromPoint(payload.position.x / window.devicePixelRatio, payload.position.y / window.devicePixelRatio);
        const terminalTarget = target?.closest<HTMLElement>("[data-terminal-drop-target]");
        setIsDragging(false);
        setIsTerminalDragging(false);
        if (terminalTarget) {
          window.dispatchEvent(new CustomEvent(terminalDropEvent, { detail: {
            sessionId: terminalTarget.dataset.sessionId,
            paths: payload.paths,
          } }));
        } else {
          pending = pending.then(() => openPaths(payload.paths));
        }
      }
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(cause => {
      if (!disposed) setError(`无法启用文件拖拽：${String(cause)}`);
    });

    return () => {
      disposed = true;
      unlisten?.();
      unlistenNative?.();
    };
  }, []);

  return { isDragging: isDragging && !isTerminalDragging, error, dismissError: () => setError(null) };
}
