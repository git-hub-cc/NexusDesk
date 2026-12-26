import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type Plyr from "plyr";
import { homeDir, join } from "@tauri-apps/api/path";
import { listen } from "@tauri-apps/api/event";
import { convertFileSrc } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, Download, FolderOpen, Import, LoaderCircle, LocateFixed, Maximize, Minimize, Pencil, Search, Trash2, Video, X } from "lucide-react";
import { DialogShell } from "@/components/DialogShell";
import { CreateNameDialog, validateEntryName } from "@/components/explorer/CreateNameDialog";
import { importMedia, importSummary } from "@/features/media/utils/mediaImport";
import { fsApi, videoApi, type LocalVideo, type VideoToolStatus } from "@/utils/api";
import { AssetVideo } from "@/components/editor/markdown/MarkdownEditor";
import { useVirtualList } from "@/hooks/useVirtualList";
import { registerTabAudioSource, tabAudioAvailable } from "@/stores/androidTabAudioStore";
import { registerVideoCliPlayer, waitForVideoMetadata } from "@/features/video/utils/videoCli";
import { CliError } from "@/utils/desktopCli";

const size = (value: number) => value > 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GB` : `${(value / 1024 ** 2).toFixed(0)} MB`;
type DownloadProgress = {
  stage: "video" | "audio" | "media" | "processing" | "retrying" | "cover";
  percent: number | null;
  detail: string;
  formatId?: string;
  received?: number;
  total?: number;
  estimated?: boolean;
};

const downloadStageLabels = {
  video: "下载视频轨道", audio: "下载音频轨道", media: "下载音视频",
  processing: "正在合并或整理文件…", retrying: "访问受限，正在切换格式重试…",
  cover: "正在生成封面…",
};

function VideoCover({ path }: { path: string | null }) {
  const [fallback, setFallback] = useState(false);
  const [fallbackUrl, setFallbackUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!path || !fallback) return;
    let disposed = false;
    let url: string | undefined;
    void fsApi.readBinaryFileLimited(path, 10 * 1024 * 1024).then(bytes => {
      if (disposed) return;
      url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)]));
      setFallbackUrl(url);
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, fallback]);
  const source = path && !failed ? (fallback ? fallbackUrl : convertFileSrc(path)) : undefined;
  return <span className="video-thumb">{source
    ? <img src={source} alt="" loading="lazy" onError={() => fallback ? setFailed(true) : setFallback(true)} />
    : <Video size={14} />}</span>;
}

const videoRowHeight = 58;

export function VideoEditor({ active, tabId }: { active: boolean; tabId: string }) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const audioSource = useId();
  useEffect(() => {
    if (tabAudioAvailable) return registerTabAudioSource(tabId, audioSource);
  }, [tabId, audioSource]);
  const [videos, setVideos] = useState<LocalVideo[]>([]);
  const [current, setCurrent] = useState<LocalVideo | null>(null);
  const [confirmVideo, setConfirmVideo] = useState<LocalVideo | null>(null);
  const [renameVideoTarget, setRenameVideoTarget] = useState<LocalVideo | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<HTMLElement>(null);
  const cliPlayer = useRef<{ player: Plyr; signal: AbortSignal } | null>(null);
  const onPlayer = useCallback((player: Plyr, signal: AbortSignal) => {
    cliPlayer.current = { player, signal };
    signal.addEventListener("abort", () => {
      if (player.fullscreen.active) player.fullscreen.exit();
      cliPlayer.current = null;
    }, { once: true });
  }, []);
  const [playRequest, setPlayRequest] = useState(0);
  const [query, setQuery] = useState("");
  const [destination, setDestination] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [overwriteDownload, setOverwriteDownload] = useState<{ url: string; destination: string } | null>(null);
  const [cancelingDownload, setCancelingDownload] = useState(false);
  const activeDownloadId = useRef<string | null>(null);
  useEffect(() => {
    return () => {
      const requestId = activeDownloadId.current;
      if (requestId) void videoApi.cancelDownload(requestId).catch(() => {});
    };
  }, []);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [importing, setImporting] = useState(false);
  const importInFlight = useRef(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [toolStatus, setToolStatus] = useState<VideoToolStatus | null>(null);
  useEffect(() => {
    if (!active || !expanded || confirmVideo) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="menu"], [role="menuitem"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [active, expanded, confirmVideo]);
  useEffect(() => {
    if (!active) {
      setExpanded(false);
      const fullscreen = cliPlayer.current?.player.fullscreen;
      if (fullscreen?.active) fullscreen.exit();
    }
  }, [active]);
  const refresh = useCallback(async () => {
    try { setVideos(await videoApi.local()); }
    catch (reason) { setMessage(String(reason)); setError(true); }
  }, []);
  useEffect(() => {
    void refresh();
    void homeDir().then(dir => join(dir, ".nexus", "video")).then(setDestination).catch(reason => {
      setMessage(String(reason)); setError(true);
    });
  }, [refresh]);
  useEffect(() => {
    let disposed = false;
    const subscription = listen("nexusdesk-cli-video-changed", () => {
      if (!disposed) void refresh();
    });
    return () => {
      disposed = true;
      void subscription.then(unlisten => unlisten()).catch(console.error);
    };
  }, [refresh]);
  useLayoutEffect(() => registerVideoCliPlayer(tabId, async request => {
    const { videoId, display, positionMs, volume, muted } = request;
    const playing = request.playing ?? (videoId === undefined ? undefined : true);
    const updates = [videoId, display, positionMs, volume, muted, playing].some(value => value !== undefined);
    const next = videoId === undefined ? current : (await videoApi.local()).find(video => video.path === videoId);
    if (!activeRef.current && updates) throw new CliError("CONFLICT", "请先激活视频标签");
    if (videoId !== undefined && !next) throw new CliError("NOT_FOUND", "本地视频不存在");
    if (!next && (positionMs !== undefined || playing === true || (display && display !== "normal")
      || volume !== undefined || muted !== undefined)) {
      throw new CliError("INVALID_ARGUMENT", "请先选择要控制的视频");
    }
    if (next && videoId !== undefined) {
      flushSync(() => {
        setSelection(next.path);
        setCurrent(next);
        setPlayRequest(0);
      });
    }
    const controller = cliPlayer.current;
    const media = playerRef.current?.querySelector("video");
    if ((positionMs !== undefined || playing) && media && controller) {
      await waitForVideoMetadata(media, controller.signal);
      if (!activeRef.current) throw new CliError("CONFLICT", "请先激活视频标签");
    }
    if (positionMs !== undefined && media) {
      media.currentTime = Number.isFinite(media.duration) ? Math.min(media.duration, positionMs / 1000) : positionMs / 1000;
    }
    if (media && volume !== undefined) media.volume = volume;
    if (media && muted !== undefined) media.muted = muted;

    let isExpanded = expanded;
    const fullscreen = controller?.player.fullscreen as (Plyr.FullscreenControl & { forceFallback: boolean }) | undefined;
    if (display !== undefined) {
      isExpanded = display === "expanded";
      setExpanded(isExpanded);
      if (display === "fullscreen" && fullscreen && !fullscreen.active) {
        // CLI 请求没有用户手势，使用 Plyr 的窗口内全屏。
        fullscreen.forceFallback = true;
        controller?.player.once("exitfullscreen", () => { fullscreen.forceFallback = false; });
        fullscreen.enter();
      } else if (display !== "fullscreen" && fullscreen?.active) {
        if (document.fullscreenElement?.contains(media ?? null)) await document.exitFullscreen();
        else fullscreen.exit();
      }
    }
    if (playing && media) await media.play();
    if (playing === false) media?.pause();
    return {
      tabId,
      mediaId: next?.path,
      playing: !!media && !media.paused && !media.ended,
      positionMs: Math.round((media?.currentTime ?? 0) * 1000),
      durationMs: media && Number.isFinite(media.duration) ? Math.round(media.duration * 1000) : undefined,
      volume: media?.volume ?? 1,
      muted: media?.muted ?? false,
      display: fullscreen?.active ? "fullscreen" : isExpanded ? "expanded" : "normal",
    };
  }), [current, expanded, tabId]);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const check = () => {
      void videoApi.status().then(status => {
        if (!disposed) setToolStatus(status);
      }).catch(() => { if (!disposed) setToolStatus(null); });
    };
    check();
    window.addEventListener("focus", check);
    return () => { disposed = true; window.removeEventListener("focus", check); };
  }, [active]);
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term ? videos.filter(video => video.name.toLocaleLowerCase().includes(term)) : videos;
  }, [videos, query]);
  const videoWindow = useVirtualList(listRef, filtered.length, videoRowHeight, active, query, 8);
  const { scrollToIndex } = videoWindow;
  const pendingLocate = useRef<string | null>(null);
  useLayoutEffect(() => {
    const path = pendingLocate.current;
    if (query || !path) return;
    pendingLocate.current = null;
    scrollToIndex(filtered.findIndex(video => video.path === path));
  }, [query, filtered, scrollToIndex]);

  const canLocateCurrent = current && videos.some(video => video.path === current.path);
  const locateCurrentVideo = () => {
    if (!current || !canLocateCurrent) return;
    const index = filtered.findIndex(video => video.path === current.path);
    setSelection(current.path);
    if (index >= 0) {
      scrollToIndex(index);
    } else {
      pendingLocate.current = current.path;
      setQuery("");
    }
  };
  const selectedVideo = filtered.find(video => video.path === selection)
    ?? filtered.find(video => video.path === current?.path);
  useEffect(() => {
    if (!active || confirmVideo) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="menu"], [role="menuitem"]')) return;
      if (target?.closest("button, a, [role=button]") && !target.closest(".video-row-select")) return;
      if (!filtered.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") {
        if (event.repeat) return;
        const video = selectedVideo ?? filtered[0];
        setSelection(video.path);
        if (current?.path === video.path) {
          const media = playerRef.current?.querySelector("video");
          if (media && !media.paused && !media.ended) media.pause();
          else setPlayRequest(request => request + 1);
        } else {
          setCurrent(video); setPlayRequest(request => request + 1);
        }
        return;
      }
      const index = filtered.findIndex(video => video.path === selectedVideo?.path);
      const nextIndex = index < 0 ? (event.key === "ArrowDown" ? 0 : filtered.length - 1)
        : Math.max(0, Math.min(filtered.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      setSelection(filtered[nextIndex].path);
      listRef.current?.focus({ preventScroll: true });
      videoWindow.scrollToIndex(nextIndex);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, confirmVideo, filtered, selectedVideo, current, videoWindow]);
  const download = async (event: React.FormEvent) => {
    event.preventDefault();
    await startDownload(url, destination);
  };
  const startDownload = async (downloadUrl: string, downloadDestination: string, overwrite = false) => {
    if (busy || importing) return;
    setBusy(true); setMessage(""); setError(false); setDownloadProgress(null);
    const requestId = crypto.randomUUID();
    activeDownloadId.current = requestId;
    setCancelingDownload(false);
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await listen<DownloadProgress>(`video-download-progress-${requestId}`, event => setDownloadProgress(event.payload));
      const result = await videoApi.download(downloadUrl, downloadDestination, requestId, overwrite);
      setMessage(result); setUrl(""); await refresh();
    } catch (reason) {
      const detail = String(reason).replace(/^Error: /, "");
      if (detail === "VIDEO_DOWNLOAD_EXISTS") {
        setOverwriteDownload({ url: downloadUrl, destination: downloadDestination });
        return;
      }
      const cancelled = detail.includes("下载已取消");
      setMessage(cancelled ? "下载已取消" : detail); setError(!cancelled);
    } finally {
      unlisten?.();
      activeDownloadId.current = null;
      setBusy(false); setCancelingDownload(false); setDownloadProgress(null);
    }
  };
  const cancelDownload = async () => {
    const requestId = activeDownloadId.current;
    if (!requestId || cancelingDownload) return;
    setCancelingDownload(true);
    try { await videoApi.cancelDownload(requestId); }
    catch { setCancelingDownload(false); }
  };
  const deleteVideo = async (video: LocalVideo) => {
    try {
      await videoApi.delete(video.path);
      if (current?.path === video.path) setCurrent(null);
      setMessage(`已删除：${video.name}`); setError(false);
      await refresh();
    } catch (reason) {
      setMessage(String(reason).replace(/^Error: /, "")); setError(true);
    }
  };
  const renameVideo = async (video: LocalVideo, name: string) => {
    const extensionIndex = video.name.lastIndexOf(".");
    const extension = extensionIndex > 0 ? video.name.slice(extensionIndex) : "";
    const currentName = extension ? video.name.slice(0, extensionIndex) : video.name;
    if (name === currentName) return;
    try {
      const newPath = await videoApi.rename(video.path, `${name}${extension}`);
      if (current?.path === video.path) setCurrent({ ...video, path: newPath, name: `${name}${extension}` });
      if (selection === video.path) setSelection(newPath);
      setMessage(`已重命名为：${name}${extension}`); setError(false);
      await refresh();
    } catch (reason) {
      setMessage(String(reason).replace(/^Error: /, "")); setError(true);
    }
  };
  const importFiles = async () => {
    if (importInFlight.current) return;
    importInFlight.current = true;
    setImporting(true);
    try {
      const result = await importMedia("video");
      if (!result) return;
      setMessage(importSummary(result, "视频")); setError(result.errors.length > 0);
      setQuery(""); await refresh();
    } catch (reason) { setMessage(String(reason)); setError(true); }
    finally { importInFlight.current = false; setImporting(false); }
  };
  return <div className={`music-page video-library absolute inset-0 bg-ide-bg text-ide-text-primary ${active ? "" : "hidden"}`}>
    <div className={`video-library-layout ${expanded ? "is-expanded" : ""}`}>
      <aside className="video-list-panel">
        <div className="video-search-row">
          <form className="music-search-form ide-control-shell" onSubmit={event => event.preventDefault()}>
            <Search size={14} className="shrink-0 text-ide-text-muted" />
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索视频文件名" aria-label="搜索视频" />
          </form>
        </div>
        <div className="music-list-heading flex shrink-0 items-center justify-between gap-2 border-b border-ide-panel-border px-5">
          <div><h2>视频</h2><p>{query ? `找到 ${filtered.length} 个视频` : `${videos.length} 个视频`}</p></div>
          <div className="flex shrink-0 items-center gap-1">
            {canLocateCurrent && (
              <button type="button" className="music-icon-button" title="定位当前视频" aria-label="定位当前视频" onClick={locateCurrentVideo}>
                <LocateFixed size={14} />
              </button>
            )}
            <button type="button" className="music-icon-button" disabled={importing || busy} onClick={() => void importFiles()}
              aria-label={importing ? "正在导入视频" : "导入视频"}
              title={importing ? "正在导入视频" : "导入视频（自动匹配同目录内的封面）"}>
              {importing ? <LoaderCircle size={14} className="animate-spin" /> : <Import size={14} />}
            </button>
          </div>
        </div>
        <div className="video-list" ref={listRef} tabIndex={0} aria-label="视频列表">
          <div className="media-virtual-list" style={{ height: videoWindow.totalHeight }}>
          {filtered.slice(videoWindow.start, videoWindow.end).map((video, offset) => <div key={video.path} className="media-virtual-row" style={{ height: videoRowHeight, transform: `translateY(${(videoWindow.start + offset) * videoRowHeight}px)` }}><div className={`video-list-row ${current?.path === video.path ? "is-current" : ""} ${selectedVideo?.path === video.path ? "is-selected" : ""}`} onClick={event => {
            if ((event.target as Element).closest(".video-row-action")) return;
            setSelection(video.path); setCurrent(video); setPlayRequest(request => request + 1);
          }}>
            <button type="button" aria-label={`播放 ${video.name}`} aria-current={current?.path === video.path ? "true" : undefined} aria-pressed={selectedVideo?.path === video.path} className="video-row-select">
            <VideoCover key={video.coverPath} path={video.coverPath} />
            <span className="video-list-copy"><strong title={video.name}>{video.name}</strong><small>{size(video.size)}</small></span>
            </button>
            <button type="button" title="打开所在目录并选中视频文件" aria-label={`打开 ${video.name} 所在目录并选中视频文件`} className="video-row-action video-row-reveal" onClick={() => { void revealItemInDir(video.path).catch(reason => { setMessage(String(reason)); setError(true); }); }}><FolderOpen size={14} /></button>
            <button type="button" title={`重命名 ${video.name}`} aria-label={`重命名 ${video.name}`} className="video-row-action" onClick={() => setRenameVideoTarget(video)}><Pencil size={14} /></button>
            <button type="button" title={`删除 ${video.name}`} aria-label={`删除 ${video.name}`} className="video-row-action video-row-delete" onClick={() => setConfirmVideo(video)}><Trash2 size={14} /></button>
          </div></div>)}
          </div>
          {!filtered.length && <div className="video-list-empty">
            <Video size={24} /><strong>{query ? "没有匹配的视频" : "视频库还是空的"}</strong>
            <span>{query ? "试试其他关键词" : "悬浮在视频标题栏可导入本地文件，也可使用下方链接下载"}</span>
          </div>}
        </div>
        <footer className="video-library-footer">
          <form onSubmit={download} className="music-search-form ide-control-shell video-url-form">
            <input type="text" required value={url} onChange={event => setUrl(event.target.value)} placeholder={toolStatus?.ytDlpAvailable ? "粘贴 YouTube、m3u8 或其他视频链接" : "粘贴视频链接或抖音分享文案"} aria-label="视频链接" aria-describedby="video-download-support" />
            {busy
              ? <button className="ide-button ide-button-secondary" type="button" onClick={() => void cancelDownload()} disabled={cancelingDownload} title="取消当前下载">
                {cancelingDownload ? <LoaderCircle size={14} className="animate-spin" /> : <X size={14} />}{cancelingDownload ? "正在取消" : "取消"}
              </button>
              : <button className="ide-button ide-button-secondary" type="submit" disabled={importing || !destination}><Download size={14} />下载</button>}
          </form>
          <p id="video-download-support" className="video-download-support" role="status">
            {toolStatus?.ytDlpAvailable
              ? toolStatus.ffmpegAvailable
                ? "支持 YouTube、m3u8 等链接；已检测到 FFmpeg，优先下载独立音视频并合并"
                : "支持 YouTube、m3u8 等链接；未检测到 FFmpeg，仅下载自带音频的视频"
              : toolStatus
                ? "支持视频直链和抖音分享；安装 yt-dlp 可下载 YouTube、m3u8 等链接"
                : "可通过 yt-dlp 支持 YouTube、m3u8 等更多视频链接"}
          </p>
          {message && <p role={error ? "alert" : "status"} className={`music-message ${error ? "is-error" : ""}`}>{message}</p>}
          {busy && <div className="video-download-progress" role="status" aria-live="polite">
            <div className="video-download-progress-heading"><span>{downloadProgress ? downloadStageLabels[downloadProgress.stage] : "正在获取视频…"}</span><span>{downloadProgress?.percent == null ? "" : `${downloadProgress.estimated ? "约 " : ""}${downloadProgress.percent.toFixed(1)}%`}</span></div>
            <progress aria-label={downloadProgress ? downloadStageLabels[downloadProgress.stage] : "正在获取视频"} max={100} value={downloadProgress?.percent ?? undefined} />
            {downloadProgress?.received != null && <small>当前轨道已下载 {size(downloadProgress.received)}{downloadProgress.total != null ? ` / ${downloadProgress.estimated ? "预计 " : ""}${size(downloadProgress.total)}` : " · 大小未知"}</small>}
            {downloadProgress?.detail && <small>{downloadProgress.detail}</small>}
          </div>}
        </footer>
      </aside>
      <section className="video-view-panel" ref={playerRef} aria-label="视频播放器">
        <button type="button" className="video-expand-button" aria-label={expanded ? "收起播放器" : "扩展播放器"} aria-pressed={expanded} title={expanded ? "收起播放器（Esc）" : "扩展播放器"} disabled={!current} onClick={() => setExpanded(value => !value)}>
          {expanded ? <Minimize size={14} /> : <Maximize size={14} />}
        </button>
        {current && <AssetVideo source={current.path} note={current.path} alt={current.name} poster={current.coverPath ? convertFileSrc(current.coverPath) : undefined} fit active={active} playRequest={playRequest} tabAudioSource={tabAudioAvailable ? audioSource : undefined} onPlayer={onPlayer} />}
      </section>
    </div>
    <Dialog.Root open={!!overwriteDownload} onOpenChange={open => { if (!open) setOverwriteDownload(null); }}>
      <DialogShell purpose="confirmation" defaultAction="overwrite-download">
        <header className="flex items-center gap-3 px-5 pt-5"><Dialog.Title className="flex-1 font-medium text-ui-heading">覆盖下载视频</Dialog.Title><Dialog.Close data-dialog-action="close" aria-label="取消" className="rounded-sm ide-compact-icon-button text-ide-text-secondary hover:bg-ide-hover"><X size={14} /></Dialog.Close></header>
        <div className="px-5 py-4"><Dialog.Description className="text-ui-sm/4 leading-6 text-ide-text-secondary">该视频已下载完成，是否覆盖并重新下载？</Dialog.Description></div>
        <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-5 py-3"><Dialog.Close data-dialog-action="cancel" className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="button" data-dialog-action="overwrite-download" className="delete-confirm-action" onClick={() => { const request = overwriteDownload; setOverwriteDownload(null); if (request) void startDownload(request.url, request.destination, true); }}>覆盖下载</button></footer>
      </DialogShell>
    </Dialog.Root>
    <Dialog.Root open={!!confirmVideo} onOpenChange={open => { if (!open) setConfirmVideo(null); }}>
      <DialogShell purpose="confirmation" defaultAction="delete">
        <header className="flex items-center gap-3 px-5 pt-5"><span className="delete-confirm-icon"><AlertTriangle size={20} /></span><Dialog.Title className="flex-1 font-medium text-ui-heading">删除本地视频</Dialog.Title><Dialog.Close data-dialog-action="close" aria-label="取消" className="rounded-sm ide-compact-icon-button text-ide-text-secondary hover:bg-ide-hover"><X size={14} /></Dialog.Close></header>
        <div className="px-5 py-4"><Dialog.Description className="text-ui-sm/4 leading-6 text-ide-text-secondary">将删除本地视频“{confirmVideo?.name}”及配套封面文件，此操作无法撤销。</Dialog.Description></div>
        <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-5 py-3"><Dialog.Close data-dialog-action="cancel" className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="button" data-dialog-action="delete" className="delete-confirm-action" onClick={() => { const video = confirmVideo; setConfirmVideo(null); if (video) void deleteVideo(video); }}>删除</button></footer>
      </DialogShell>
    </Dialog.Root>
    {renameVideoTarget && <CreateNameDialog title="重命名视频" description={`位置：${renameVideoTarget.path}`} label="新名称" initialName={renameVideoTarget.name.slice(0, renameVideoTarget.name.lastIndexOf(".") > 0 ? renameVideoTarget.name.lastIndexOf(".") : undefined)}
      onClose={() => setRenameVideoTarget(null)} onCreate={name => renameVideo(renameVideoTarget, name)} validate={validateEntryName} />}
  </div>;
}
