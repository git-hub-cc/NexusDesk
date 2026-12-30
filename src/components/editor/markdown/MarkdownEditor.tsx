import { useEditorSplit } from "../shared/useEditorSplit";
import { EditorView } from "@codemirror/view";
import { showError } from "@/utils/dialogs";
import { memo, useEffect, useLayoutEffect, useState, useMemo, useRef } from "react";
import { imageUrl, resolveAsset } from "@/utils/assets";
import { SvgEditor } from "../media/SvgEditor";
import { HtmlEditor } from "./HtmlEditor";
import { RemotionEditor } from "../remotion/RemotionEditor";
import { isRemotionManifest } from "../remotion/service";
import { openMarkdownFileLink, resolveMarkdownFileLink } from "@/features/markdown/utils/markdownFileLink";
import { samePath } from "@/utils/paths";
import { EditorModeButtons } from "../shared/EditorModeButtons";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { TreeGraphPreview } from "../graph/TreeGraphPreview";
import { CodeMirrorEditor } from "../code/CodeMirrorEditor";
import { previewPositions } from "./previewPositions";
import { useLayoutStore } from "@/stores/layoutStore";
import { writeUI } from "@/utils/uiPersistence";
import { GitComparison } from "../git/GitComparison";
import { MergeConflictEditor } from "../git/MergeConflictEditor";
import { GitImageDiffEditor } from "../git/GitImageDiffEditor";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import { playRequestedMedia, type MediaPlaybackRequest } from "@/stores/mediaPlaybackRequest";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

// 将进度保留在组件外部，因为切换标签页会卸载播放器。
const videoProgress = new Map<string, number>();

export function AssetVideo({ source, note, alt, poster, fit = false, active = true, playRequest = 0, playbackRequest, tabAudioSource, onPlayer }: { source: string; note: string; alt?: string; poster?: string; fit?: boolean; active?: boolean; playRequest?: number; playbackRequest?: MediaPlaybackRequest; tabAudioSource?: string; onPlayer?: (player: Plyr, signal: AbortSignal) => void }) {
  const playerHostRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const asset = useMemo(() => {
    try {
      const path = resolveAsset(note, source);
      return { url: /^(https?:|data:|blob:|tauri:)/i.test(path) ? path : convertFileSrc(path), error: "" };
    } catch (error) {
      return { url: "", error: String(error) };
    }
  }, [note, source]);

  useLayoutEffect(() => {
    const host = playerHostRef.current;
    if (!host || !asset.url) return;
    // Plyr 销毁时会用克隆节点替换媒体；将媒体放在此宿主内部，
    // 确保每次副作用初始化（包括 StrictMode）都能获取有效节点。
    const video = document.createElement("video");
    if (tabAudioSource) {
      video.dataset.androidTabAudio = tabAudioSource;
      video.crossOrigin = "anonymous";
    }
    video.preload = "auto";
    video.playsInline = true;
    if (poster) video.poster = poster;
    video.controls = true;
    video.className = "w-full h-auto";
    host.replaceChildren(video);
    setReady(false);
    setError("");
    const player = new Plyr(video, {
      controls: ['play-large', 'play', 'progress', 'current-time', 'mute', 'volume', 'captions', 'settings', 'pip', 'airplay', 'fullscreen'],
      settings: ['captions', 'quality', 'speed', 'loop'],
    });
    const lifetime = onPlayer && new AbortController();
    if (lifetime) onPlayer?.(player, lifetime.signal);
    const savedTime = videoProgress.get(asset.url) ?? 0;
    let restored = false;
    let restoringSeek = false;
    const saveProgress = () => {
      if (!restored || restoringSeek || video.readyState < HTMLMediaElement.HAVE_METADATA || !Number.isFinite(video.currentTime)) return;
      videoProgress.set(asset.url, video.currentTime);
    };
    const restoreProgress = () => {
      if (restored) return;
      const time = Number.isFinite(video.duration) ? Math.min(savedTime, video.duration) : savedTime;
      if (time > 0) {
        try {
          restoringSeek = true;
          video.currentTime = time;
        } catch {
          restoringSeek = false;
        }
      }
      restored = true;
    };
    // 在媒体元素上监听，确保缓存的首帧也能被处理。
    const loaded = () => {
      if (restored && !restoringSeek && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) setReady(true);
    };
    const seeked = () => {
      restoringSeek = false;
      saveProgress();
      loaded();
    };
    let fallbackAttempted = false;
    const tryH264Fallback = () => {
      if (fallbackAttempted || !/\.mp4(?:$|[?#])/i.test(asset.url)) return false;
      fallbackAttempted = true;
      setError("");
      void invoke<string>("transcode_video_for_preview", { path: resolveAsset(note, source) })
        .then(convertedPath => {
          if (video.isConnected) {
            video.pause();
            video.removeAttribute("src");
            video.load();
            video.src = convertFileSrc(convertedPath);
            void video.load();
          }
        })
        .catch(error => {
          if (video.isConnected) {
            const detail = error instanceof Error ? error.message : String(error);
            setError(`视频兼容转换失败：${detail}`);
          }
        });
      return true;
    };
    const failed = () => {
      if (tryH264Fallback()) return;
      setError(video.error?.message || "无法解码或读取视频");
    };
    const pauseWhenHidden = () => {
      if (!activeRef.current && document.pictureInPictureElement !== video) video.pause();
    };
    video.addEventListener("leavepictureinpicture", pauseWhenHidden);
    video.addEventListener("play", pauseWhenHidden);
    video.addEventListener("loadedmetadata", restoreProgress);
    video.addEventListener("loadeddata", loaded);
    video.addEventListener("seeked", seeked);
    video.addEventListener("timeupdate", saveProgress);
    video.addEventListener("pause", saveProgress);
    video.addEventListener("ended", saveProgress);
    video.addEventListener("error", failed);
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) restoreProgress();
    loaded();
    if (video.error) failed();
    // HEVC 的音轨可能正常加载而画面始终不可用，需要先检查实际编码。
    const path = resolveAsset(note, source);
    if (/\.mp4$/i.test(path) && !/^(https?:|data:|blob:|tauri:|asset:)/i.test(path)) {
      void invoke<string>("prepare_video_for_preview", { path })
        .then(preparedPath => {
          if (video.isConnected) video.src = convertFileSrc(preparedPath);
        })
        .catch(error => {
          if (video.isConnected) setError(error instanceof Error ? error.message : String(error));
        });
    } else {
      video.src = asset.url;
    }
    return () => {
      lifetime?.abort();
      // 在 Plyr 销毁时重置媒体之前，捕获精确播放位置。
      saveProgress();
      video.removeEventListener("loadedmetadata", restoreProgress);
      video.removeEventListener("loadeddata", loaded);
      video.removeEventListener("seeked", seeked);
      video.removeEventListener("timeupdate", saveProgress);
      video.removeEventListener("pause", saveProgress);
      video.removeEventListener("ended", saveProgress);
      video.removeEventListener("error", failed);
      video.removeEventListener("leavepictureinpicture", pauseWhenHidden);
      video.removeEventListener("play", pauseWhenHidden);
      video.pause();
      player.destroy();
      host.replaceChildren();
    };
  }, [asset.url, note, onPlayer, poster, source, tabAudioSource]);

  useEffect(() => {
    if (!playRequest || !activeRef.current) return;
    const video = playerHostRef.current?.querySelector("video");
    // 每次点击列表都请求播放，包括点击当前视频。
    // 切换媒体源可能取消此前尚未完成的播放 Promise。
    void video?.play().catch(() => {});
  }, [asset.url, playRequest]);

  useLayoutEffect(() => {
    if (active) playRequestedMedia(playerHostRef.current?.querySelector("video"), playbackRequest);
  }, [active, playbackRequest]);

  useEffect(() => {
    const video = playerHostRef.current?.querySelector("video");
    if (!active && video && document.pictureInPictureElement !== video) video.pause();
  }, [active]);

  const failure = asset.error || error;
  return (
    <div className={fit ? "asset-video asset-video-fit" : "asset-video my-4 rounded-sm overflow-hidden border border-ide-panel-border bg-ide-video-bg"} aria-busy={!ready && !failure}>
      {(!ready || failure) && <div className="asset-video-status" role="status" title={failure || undefined}>
        {failure ? `视频加载失败：${alt || source}。${failure}` : "视频加载中…"}
      </div>}
      <div ref={playerHostRef} className="asset-video-player" style={{ visibility: ready && !failure ? "visible" : "hidden" }} />
    </div>
  );
}

export function VideoTabPreview({ tab, active, playbackRequest }: { tab: Tab; active: boolean; playbackRequest?: MediaPlaybackRequest }) {
  // 首次访问时才加载，随后保留媒体直到标签页关闭。
  const visited = useRef(false);
  if (active) visited.current = true;
  if (!visited.current) return null;
  return <div className="absolute inset-0 flex flex-col bg-ide-bg outline-none select-none"
    style={{ visibility: active ? "visible" : "hidden", opacity: active ? 1 : 0, pointerEvents: active ? "auto" : "none" }} aria-hidden={!active} inert={!active}>
    <div className="workspace-toolbar markdown-toolbar px-4 border-ide-panel-border text-ui-sm/4 text-ide-text-secondary">
      <span className="min-w-0 truncate" title={tab.path}>{tab.path}</span>
      <span className="ml-auto flex w-16 shrink-0 flex-col whitespace-nowrap text-right leading-tight">
        <span>视频预览</span>
        <span>支持硬解</span>
      </span>
    </div>
    <div className="relative flex-1 min-h-0 min-w-0 bg-ide-surface-active overflow-hidden">
      <AssetVideo source={tab.path} note={tab.path} alt={tab.title} fit active={active} playbackRequest={playbackRequest} />
    </div>
  </div>;
}

function MarkdownPreviewPane({ pane, tabId, previewRef, className, children }: {
  pane: "left" | "right";
  tabId: string;
  previewRef: React.RefObject<HTMLDivElement | null>;
  className: string;
  children: React.ReactNode;
}) {
  useLayoutEffect(() => {
    const element = previewRef.current;
    if (!element) return;
    const root = useWorkspaceStore.getState().rootPath;
    const positions = previewPositions[pane];
    const position = positions.get(tabId);
    element.scrollTop = position?.top ?? 0;
    element.scrollLeft = position?.left ?? 0;
    const snapshot = () => {
      if (root) writeUI(root, `preview:${pane}:${tabId}`, { top: element.scrollTop, left: element.scrollLeft });
    };
    window.addEventListener("nexusdesk-snapshot-ui", snapshot);
    return () => {
      // 此带键组件会在 React 移除其滚动容器前完成清理。
      snapshot();
      window.removeEventListener("nexusdesk-snapshot-ui", snapshot);
    };
  }, [pane, tabId, previewRef]);

  return <div ref={previewRef} className={className} tabIndex={0} data-allow-text-selection onScroll={event => {
    previewPositions[pane].set(tabId, { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft });
  }}>{children}</div>;
}

const MarkdownPreview = memo(({ content, path, pane }: { content: string; path: string; pane: "left" | "right" }) => {
  const [html, setHtml] = useState("");
  const articleRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let cancelled = false;
    void invoke<string>("render_markdown", { markdown: content }).then(rendered => {
      if (cancelled) return;
      const document = new DOMParser().parseFromString(rendered, "text/html");
      document.querySelectorAll("a[href]").forEach(link => {
        link.setAttribute("data-allow-text-selection", "");
      });
      document.querySelectorAll<HTMLImageElement | HTMLVideoElement>("img[src], video[src]").forEach(media => {
        const source = media.getAttribute("src") || "";
        if (/^(https?:|data:|blob:|tauri:|asset:)/i.test(source)) return;
        try {
          media.setAttribute("data-markdown-src", source);
          media.setAttribute("src", media.tagName === "IMG" ? imageUrl(resolveAsset(path, source)) : convertFileSrc(resolveAsset(path, source)));
        } catch { /* 无法解析的资源保留原始地址。 */ }
      });
      setHtml(document.body.innerHTML);
    }).catch(() => {
      if (!cancelled) setHtml(`<pre>${content.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`);
    });
    return () => { cancelled = true; };
  }, [content, path]);
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const click = (event: MouseEvent) => {
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a");
      if (!link) return;
      const href = link.getAttribute("href") || "";
      if (href.startsWith("#")) {
        event.preventDefault();
        let fragment = href.slice(1); try { fragment = decodeURIComponent(fragment); } catch { /* 保留格式错误的片段。 */ }
        article.querySelector<HTMLElement>(`#user-content-${CSS.escape(fragment)}`)?.scrollIntoView({ block: "start" });
      } else if (/^https?:/i.test(href)) {
        event.preventDefault();
        try {
          const url = new URL(href);
          const state = useWorkspaceStore.getState();
          const id = `browser:${crypto.randomUUID()}`;
          state.openTab({ id, path: id, title: url.hostname, browser: { root: state.rootPath ?? "", url: url.href } }, { pane });
        } catch (error) { showError(`打开链接失败：${String(error)}`); }
      } else if (!/^(mailto:|#)/i.test(href)) {
        event.preventDefault();
        if (!href) return;
        void (async () => {
          const target = resolveMarkdownFileLink(path, href);
          if (!await openMarkdownFileLink(target.path, pane) || !target.fragment) return;
          const state = useWorkspaceStore.getState();
          const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
          const opened = tabs.find(tab => samePath(tab.path, target.path));
          if (!opened || !/\.(md|markdown|mdown|mkd)$/i.test(target.path)) return;
          const rendered = await invoke<string>("render_markdown", { markdown: opened.content ?? "" });
          const document = new DOMParser().parseFromString(rendered, "text/html");
          const heading = document.getElementById(`user-content-${target.fragment}`);
          if (!heading) return;
          const title = heading.textContent?.trim();
          const line = (opened.content ?? "").split("\n").findIndex(text => text.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim() === title);
          if (line >= 0) {
            useWorkspaceStore.getState().setMarkdownMode(opened.id, pane, "source");
            useWorkspaceStore.getState().locateGraph(opened.path, line + 1, pane);
          }
        })().catch(error => showError(`打开链接失败：${String(error)}`));
      }
    };
    const doubleClick = (event: MouseEvent) => {
      const image = (event.target as HTMLElement).closest<HTMLImageElement>("img");
      const source = image?.getAttribute("data-markdown-src") || image?.getAttribute("src") || "";
      if (!image || /^(https?:|data:|blob:|tauri:|asset:)/i.test(source)) return;
      try {
        const imagePath = resolveAsset(path, source);
        void openWorkspaceFile(imagePath, { pane }).catch(error => showError(String(error)));
      } catch (error) {
        showError(String(error));
      }
    };
    article.addEventListener("click", click); article.addEventListener("dblclick", doubleClick);
    return () => { article.removeEventListener("click", click); article.removeEventListener("dblclick", doubleClick); };
  }, [path, html, pane]);
  return <article ref={articleRef} className="markdown-preview" aria-label="Markdown 预览" dangerouslySetInnerHTML={{ __html: html || (content ? "" : '<p class="markdown-empty">暂无内容，在源码模式下开始编写 Markdown。</p>') }} />;
});

export function MarkdownEditor({ pane, tabId, active }: { pane: "left" | "right"; tabId: string; active: boolean }) {
  const tab = useWorkspaceStore(state => {
    const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
    return tabs.find(tab => tab.id === tabId);
  });
  const setMode = useWorkspaceStore(state => state.setMarkdownMode);
  const setFocusedPane = useWorkspaceStore(state => state.setFocusedPane);
  const previewRef = useRef<HTMLDivElement>(null);
  const sourceWidth = useLayoutStore(state => state.markdownSplitRatio);
  const setSourceWidth = useLayoutStore(state => state.setMarkdownSplitRatio);
  const { splitContainerRef, containerStyle, sourceStyle, splitHandle } = useEditorSplit({
    position: sourceWidth, onChange: setSourceWidth, label: "调整源码与预览宽度",
  });
  const isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(tab?.path ?? "");
  const isTree = /\.tree$/i.test(tab?.path ?? "");
  const isTimeline = /^[A-Za-z]:.*[\\/]nexus\.remotion\.json$/i.test(tab?.path ?? "");
  const isNative = /^[A-Za-z]:.*[\\/]package\.json$/i.test(tab?.path ?? "")
    && isRemotionManifest(tab?.content ?? "");
  const isRemotion = isTimeline || isNative;
  const modeKey = "remotion.mode:" + tab?.path;
  const remembered = useMemo(() => isRemotion ? localStorage.getItem(modeKey) : null, [isRemotion, modeKey]);
  const mode: NonNullable<Tab["markdownMode"]> = isNative ? tab?.markdownMode ?? "source" : isTimeline
    ? tab?.markdownMode ?? (remembered === "split" || remembered === "source" ? remembered : "preview")
    : (isMarkdown || isTree) ? tab?.markdownMode ?? "source" : "source";
  const sourceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode !== "split" || !isMarkdown) return;
    const editor = splitContainerRef.current?.querySelector<HTMLElement>(".cm-editor");
    const view = editor ? EditorView.findFromDOM(editor) : null;
    const source = view?.scrollDOM;
    const preview = previewRef.current;
    if (!view || !source || !preview) return;
    const expected = new WeakMap<HTMLElement, number>();
    let frame = 0;
    const sync = (from: HTMLElement, to: HTMLElement) => {
      const previous = expected.get(from);
      expected.delete(from);
      if (previous !== undefined && Math.abs(from.scrollTop - previous) < 1) return;
      const range = from.scrollHeight - from.clientHeight;
      const top = range > 0 ? from.scrollTop / range * Math.max(0, to.scrollHeight - to.clientHeight) : 0;
      to.scrollTop = top;
      expected.set(to, to.scrollTop);
    };
    const fromSource = () => sync(source, preview);
    const fromPreview = () => sync(preview, source);
    source.addEventListener("scroll", fromSource, { passive: true });
    preview.addEventListener("scroll", fromPreview, { passive: true });
    frame = requestAnimationFrame(fromSource);
    return () => {
      cancelAnimationFrame(frame);
      source.removeEventListener("scroll", fromSource);
      preview.removeEventListener("scroll", fromPreview);
    };
  }, [mode, tab?.id, isMarkdown, splitContainerRef]);

  const syncTreeToSource = (line: number) => {
    if (mode !== "split") return;
    const editor = splitContainerRef.current?.querySelector<HTMLElement>(".cm-editor");
    const view = editor ? EditorView.findFromDOM(editor) : null;
    if (!view) return;
    const target = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
    view.dispatch({ effects: EditorView.scrollIntoView(target.from, { y: "start" }) });
  };

  if (tab?.reverseTree) return <TreeGraphPreview content="" path={tab.path} pane={pane} previewOnly reverseTree={tab.reverseTree} onOpenSource={async (path, line) => {
    if (!await openWorkspaceFile(path, { pane })) return;
    useWorkspaceStore.getState().locateGraph(path, line, useWorkspaceStore.getState().focusedPane);
  }} />;

  const handleDiffChange = (content: string) => {
    if (tab) useWorkspaceStore.getState().updateTabContent(tab.id, content, pane);
  };

  if (tab?.imageDiff) return <GitImageDiffEditor key={tab.id} tab={tab} />;
  if (tab?.mergeConflict) return <MergeConflictEditor key={tab.id} tab={tab} />;
  if (tab?.diff !== undefined) return <GitComparison key={`${tab.id}:${tab.diffEntry?.token ?? 0}`} tab={tab} pane={pane} onChange={handleDiffChange} />;
  if (tab?.revision) return <div className="absolute inset-0 flex flex-col bg-ide-bg select-text">
    <div className="workspace-toolbar flex px-2 text-ui-sm/4 border-b border-ide-panel-border text-ide-link">{tab.path} · {tab.revision.slice(0, 8)} · 历史快照（只读）</div>
    <div className="flex-1 overflow-auto"><pre className="text-ui-sm/4 py-2 min-w-max">{(tab.content ?? "").split("\n").map((line, i) => <div key={i} className="flex leading-5"><span className="w-14 shrink-0 text-right pr-3 text-ide-text-muted select-none">{i + 1}</span><code className="pr-4">{line || " "}</code></div>)}</pre></div>
  </div>;
  if (tab && /\.html?$/i.test(tab.path)) return <HtmlEditor key={tab.id} tab={tab} pane={pane} active={active} />;
  if (tab && /\.svg$/i.test(tab.path)) return <SvgEditor key={tab.id} tab={tab} pane={pane} active={active} />;

  return (
      <div className="absolute inset-0 flex min-h-0 flex-col" onFocusCapture={() => setFocusedPane(pane)} onPointerDown={() => setFocusedPane(pane)}>
        {(isMarkdown || isTree || isRemotion) && (
            <div className="workspace-toolbar workspace-toolbar-scroll markdown-toolbar" role="group" aria-label="显示模式">
              <EditorModeButtons mode={mode} onChange={id => {
                if (tab) setMode(tab.id, pane, id);
                if (isTimeline) localStorage.setItem(modeKey, id);
              }} />
            </div>
        )}
        <div ref={splitContainerRef} className="flex min-h-0 flex-1 overflow-hidden" style={containerStyle}>
          {/* 保持源码编辑器挂载，以保留光标和撤销历史。 */}
          <div ref={sourceRef} className={`relative min-w-0 ${mode === "preview" ? "hidden" : mode === "split" ? "shrink-0" : "w-full"}`}
               style={mode === "split" ? sourceStyle : undefined}>
            <CodeMirrorEditor pane={pane} tabId={tabId} navigationEnabled={active && mode !== "preview"} />
          </div>
          {mode === "split" && splitHandle}
          {isRemotion && tab ? (
            <div className={mode === "source" ? "hidden" : "relative min-w-0 flex-1"}>
              <RemotionEditor key={tab.path} tab={tab} pane={pane} active={active && mode !== "source"}
                sourceRef={sourceRef} nativeProject={isNative} />
            </div>
          ) : mode !== "source" && (
              <MarkdownPreviewPane pane={pane} tabId={tab?.id ?? ""} previewRef={previewRef} key={tab?.id} className={`min-w-0 overflow-auto select-text outline-none ${mode === "split" ? "flex-1" : "w-full"}`}>
                {isTree ? <TreeGraphPreview content={tab?.content ?? ""} path={tab?.path ?? ""} pane={pane} previewOnly={mode === "preview"} onScrollLine={syncTreeToSource} /> : <MarkdownPreview content={tab?.content ?? ""} path={tab?.path ?? ""} pane={pane} />}
              </MarkdownPreviewPane>
          )}
        </div>
      </div>
  );
}
