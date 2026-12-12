import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Tab } from "@/stores/workspaceStore";
import { useDiffSplit } from "./useDiffSplit";

export function GitImageDiffEditor({ tab }: { tab: Tab }) {
  const { splitContainerRef, splitStyle, splitHandle } = useDiffSplit();
  const [images, setImages] = useState<(string | null)[] | null>(null);
  const [error, setError] = useState("");
  const comparison = tab.imageDiff!;
  const [refreshToken, setRefreshToken] = useState(0);
  useEffect(() => {
    if (comparison.commitId) return;
    const refresh = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail === comparison.repoPath) setRefreshToken(value => value + 1);
    };
    window.addEventListener("workspace-status-refresh", refresh);
    window.addEventListener("git-comparison-refresh", refresh);
    return () => {
      window.removeEventListener("workspace-status-refresh", refresh);
      window.removeEventListener("git-comparison-refresh", refresh);
    };
  }, [comparison]);
  useEffect(() => {
    let disposed = false;
    const urls: string[] = [];
    setImages(null); setError("");
    const ext = tab.path.split(".").pop()?.toLowerCase();
    const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : ext === "ico" ? "image/x-icon" : `image/${ext}`;
    void invoke<[number[] | null, number[] | null]>("get_git_image_diff", {
      repoPath: comparison.repoPath, path: tab.path, mode: comparison.staged ? "staged" : "local", commitId: comparison.commitId ?? null,
    }).then(pair => {
      if (disposed) return;
      setImages(pair.map(bytes => {
        if (bytes === null) return null;
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        urls.push(url); return url;
      }));
    }).catch(error => { if (!disposed) setError(String(error)); });
    return () => { disposed = true; urls.forEach(url => URL.revokeObjectURL(url)); };
  }, [tab.path, comparison.repoPath, comparison.staged, comparison.commitId, tab.reloadToken, refreshToken]);
  const labels = tab.diffLabels ?? (comparison.staged ? ["HEAD · 修改前", "暂存区 · 修改后"] : ["HEAD · 最近提交", "工作区 · 当前文件"]);
  return <div ref={splitContainerRef} tabIndex={-1} style={splitStyle} className="git-image-diff-editor absolute inset-0 flex min-h-0 flex-col outline-none focus:outline-none">
    <div className="workspace-toolbar flex border-b border-ide-panel-border px-3 py-2 text-ui-sm/4 text-ide-text-secondary truncate" title={tab.path}>{tab.title}</div>
    {error ? <div role="alert" className="p-4 text-ide-status-red text-ui-title">{error}</div>
      : !images ? <div role="status" className="p-4 text-ide-text-secondary text-ui-title">正在加载图片对比…</div>
      : <div className="git-diff-panes">
        {images.map((url, index) => <section key={index} aria-label={labels[index]}
          className="flex min-w-0 min-h-0 flex-col">
          <div className={`px-3 py-2 text-ui-sm/4 border-b border-ide-panel-border ${index === 0 ? "text-ide-status-red" : "text-ide-status-green"}`}>{labels[index]}</div>
          <div className="image-transparency-grid flex-1 min-h-0 overflow-auto p-4">
            {url ? <DiffImage url={url} label={labels[index]} />
              : <div className="h-full flex items-center justify-center text-ui-title text-ide-text-secondary">{index === 0 ? "无图片（新增文件）" : "无图片（文件已删除）"}</div>}
          </div>
        </section>)}
        {splitHandle}
      </div>}
  </div>;
}

function DiffImage({ url, label }: { url: string; label: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <div role="alert" className="text-ui-title text-ide-status-red">图片加载失败</div>
    : <img src={url} alt={label} className="block max-w-full h-auto mx-auto" onError={() => setFailed(true)} />;
}
