import { browserOpenFocusOnCreate, finishBrowserOpen, reserveBrowser } from "@/features/browser/utils/browserPool";
import { browserVisibility } from "@/features/browser/utils/browserVisibility";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { registerTabAudioSource } from "@/stores/androidTabAudioStore";
import { MUSIC_HOME, VIDEO_HOME, CHAT_HOME } from "@/stores/workspaceStore";
import { MusicEditor } from "@/components/music/MusicEditor";
import { VideoEditor } from "@/components/video/VideoEditor";
import { ChatEditor } from "@/components/chat/ChatEditor";
import { BrowserDownloads } from "./BrowserDownloads";
import { BrowserToolbar } from "./BrowserToolbar";
import { NavigationHome } from "@/components/navigation/NavigationHome";

export const BROWSER_HOME = "nexusdesk:nav";

type BrowserPage = {
  url: string;
  title: string;
  documentTitle?: string;
  reloadQueued?: boolean;
  initialNavigation?: { title?: { url: string; value: string } };
};

let layoutRevision = 0;

function hideBrowser(label: string, pane: "left" | "right", reason: string) {
  if (!label) return Promise.resolve();
  return invoke("browser_layout", {
    label, pane, revision: ++layoutRevision, active: false,
    x: 0, y: 0, width: 0, height: 0, visible: false, reason,
  });
}

export function openNavigationHome(pane: "left" | "right") {
  const state = useWorkspaceStore.getState();
  state.setFocusedPane(pane);
  const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
  const home = tabs.find(tab => tab.browser?.url === BROWSER_HOME);
  if (home) {
    state.openTab(home, { pane });
    return;
  }
  const id = `browser:${crypto.randomUUID()}`;
  state.openTab({ id, path: id, title: "导航", browser: { root: state.rootPath ?? "", url: BROWSER_HOME } }, { pane });
}

export function validateBrowserAddress(value: string): string {
  const trimmed = value.trim();
  const input = /^(?:https?:\/\/|chrome-extension:\/\/)/i.test(trimmed) ? trimmed : `http://${trimmed}`;
  if (/\s/.test(input)) {
    throw new Error("请输入有效的网址，例如 example.com");
  }
  const url = new URL(input);
  if (!url.hostname) throw new Error("请输入有效的网址");
  return url.href;
}

function browserDiagnosticUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch { return "invalid-url"; }
}

function updateBrowserTabs(tabs: Tab[], id: string, url: string, title?: string, newDocument = false): Tab[] {
  const fallback = new URL(url).hostname || "网页";
  return tabs.map(item => {
    if (item.id !== id || !item.browser) return item;
    if (item.browser.url === BROWSER_HOME && item.browser.homeHistory) {
      return {
        ...item,
        browser: { ...item.browser, homeHistory: {
          ...item.browser.homeHistory,
          url,
          title: title !== undefined ? title.trim() || fallback : item.browser.homeHistory.title,
        } },
      };
    }
    return {
      ...item,
      title: title !== undefined ? title.trim() || fallback : item.title,
      browser: {
        ...item.browser,
        url,
        documentTitle: resolveDocumentTitle(item.browser.documentTitle, title, newDocument),
        homeHistory: item.browser.homeHistory?.url === url ? item.browser.homeHistory : undefined,
      },
    };
  });
}

function resolveDocumentTitle(previous: string | undefined, title: string | undefined, newDocument: boolean) {
  return title?.trim() ?? (newDocument ? undefined : previous);
}

export function BrowserEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  if (!visited && !active) return null;
  if (tab.browser?.url === MUSIC_HOME) return <MusicEditor active={active} tabId={tab.id} />;
  if (tab.browser?.url === VIDEO_HOME) return <VideoEditor active={active} tabId={tab.id} />;
  if (tab.browser?.url === CHAT_HOME) return <ChatEditor active={active} pane={pane} />;
  return tab.browser?.url === BROWSER_HOME && !tab.browser.homeHistory
    ? <NavigationEditor tab={tab} pane={pane} active={active} />
    : <NativeBrowserEditor tab={tab} pane={pane} active={active} />;
}

function NavigationEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const browserRoot = tab.browser!.root;
  const extensionLabel = useRef("");
  const [extensionsReady, setExtensionsReady] = useState(false);
  const [extensionsRequested, setExtensionsRequested] = useState(false);
  const [extensionsGeneration, setExtensionsGeneration] = useState(0);
  const [extensionsError, setExtensionsError] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    setExtensionsReady(false);
    if (!extensionsRequested) return;
    if (!navigator.userAgent.includes("Windows")) return;
    let isDisposed = false;
    let created = false;
    const label = reserveBrowser("about:blank").label;
    extensionLabel.current = label;
    const close = () => invoke("browser_action", { label, action: "close" }).catch(reason => {
      console.warn("Browser action failed", { label, action: "close", reason });
    });
    void (async () => {
      await invoke("create_browser", { label, url: "about:blank", suppressInitialDownloads: true });
      created = true;
      if (isDisposed) await close();
      else setExtensionsReady(true);
    })().catch(reason => {
      if (!isDisposed) {
        setExtensionsError(`无法打开浏览器扩展：${String(reason)}`);
      }
      void close();
    });
    return () => {
      isDisposed = true;
      if (created) void close();
      extensionLabel.current = "";
    };
  }, [pane, browserRoot, extensionsRequested, extensionsGeneration]);

  useEffect(() => {
    if (!extensionsReady) return;
    const label = extensionLabel.current;
    if (!label) return;
    if (active) {
      let cancelled = false;
      void invoke("browser_action", { label, action: "resume" }).then(() => {
        if (!cancelled && extensionLabel.current === label) setExtensionsError("");
      }).catch(reason => {
        if (cancelled || extensionLabel.current !== label) return;
        setExtensionsError(`无法恢复浏览器扩展：${String(reason)}`);
      });
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(() => {
      void invoke("browser_action", { label, action: "suspend" }).catch(reason => {
        console.warn("Browser action failed", { label, action: "suspend", reason });
      });
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [active, extensionsReady, extensionsGeneration]);

  const changeExtensionsOpen = (open: boolean) => {
    setExtensionsError("");
    if (!open) setExtensionsReady(false);
    setExtensionsRequested(open);
  };
  const retryExtensions = () => {
    setExtensionsReady(false);
    setExtensionsError("");
    setExtensionsGeneration(value => value + 1);
  };

  const openUrl = (value: string, newTab = false) => {
    try {
      const url = new URL(value);
      if (!["https:", "http:", "chrome-extension:"].includes(url.protocol)) throw new Error("请输入网页或扩展页面地址");
      const state = useWorkspaceStore.getState();
      state.setFocusedPane(pane);
      if (newTab) {
        const id = `browser:${crypto.randomUUID()}`;
        state.openTab({ id, path: id, title: url.hostname, browser: { root: browserRoot, url: url.href } });
      } else {
        const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser
          ? { ...item, title: url.hostname, browser: { ...item.browser, url: url.href, openedFromNavigationHome: true } }
          : item);
        useWorkspaceStore.setState(current => ({ leftTabs: update(current.leftTabs), rightTabs: update(current.rightTabs) }));
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请输入有效的网址"); }
  };
  const navigateAddress = (value: string) => {
    try {
      const url = validateBrowserAddress(value);
      setError("");
      openUrl(url);
      setAddress("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请输入有效的网址"); }
  };
  return <div className={`absolute inset-0 flex flex-col bg-ide-bg ${active ? "" : "hidden"}`}>
    <BrowserToolbar address={address} currentUrl="" ready extensionsReady={extensionsReady && !extensionsError} onExtensionsOpenChange={changeExtensionsOpen} getLabel={() => extensionLabel.current}
      extensionsFailure={extensionsError ? { message: extensionsError, retry: retryExtensions } : undefined}
      onAddressChange={setAddress} onNavigate={navigateAddress} onBack={() => {}} onForward={() => {}}
      onReload={() => setRefreshKey(value => value + 1)} onHome={() => { setAddress(""); setError(""); setRefreshKey(value => value + 1); }}
      onAutofill={async () => { if (extensionLabel.current) await invoke("browser_action", { label: extensionLabel.current, action: "autofill" }); }}
      onOpenExtensionUrl={async (url, newTab) => { openUrl(url, newTab); }}
      onExtensionInstalled={async () => { if (extensionLabel.current) await invoke("browser_action", { label: extensionLabel.current, action: "reload" }); }}
      canGoBack={false} canGoForward={false} />
    {error && <div role="status" className="border-b border-ide-panel-border px-3 py-2 text-ui-sm/4 text-ide-status-red">{error}</div>}
    <div className="min-h-0 flex-1"><NavigationHome key={refreshKey} onNavigate={openUrl} /></div>
  </div>;
}

function NativeBrowserEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const { root: browserRoot, gdMusicProfile, automation } = tab.browser!;
  const host = useRef<HTMLDivElement>(null);
  const isHome = tab.browser!.url === BROWSER_HOME;
  const initialUrl = isHome ? tab.browser!.homeHistory!.url : tab.browser!.url;
  const currentUrl = useRef(initialUrl);
  const activeRef = useRef(active);
  activeRef.current = active && !isHome;
  const isHomeRef = useRef(isHome);
  isHomeRef.current = isHome;
  const [address, setAddress] = useState(initialUrl === "about:blank" ? "" : initialUrl);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [nativeHistory, setNativeHistory] = useState({ back: false, forward: false });
  const [refreshKey, setRefreshKey] = useState(0);
  const [homeAddress, setHomeAddress] = useState("");
  const editingRef = useRef(false);
  const labelRef = useRef("");
  const syncLayout = useRef<() => void>(() => {});
  const refreshNativeHistory = useRef<() => void>(() => {});
  const [viewGeneration, setViewGeneration] = useState(0);
  const pendingView = useRef<(ReturnType<typeof reserveBrowser> & { url: string; index?: number }) | undefined>(undefined);
  // 网页在各自的原生视图中保留站内历史，导航页作为独立条目连接这些视图。
  const historyEntries = useRef<string[]>([]);
  const historyIndex = useRef(-1);
  const viewPages = useRef(new Map<string, BrowserPage>());
  const nativeStepsToHome = useRef(new Map<string, number>());
  const switching = useRef(false);
  const homeTransitioning = useRef(false);
  const movingHistory = useRef(false);

  useEffect(() => {
    if (ready && !isHome) return registerTabAudioSource(tab.id, labelRef.current);
  }, [ready, tab.id, isHome, viewGeneration]);

  useEffect(() => {
    if (!ready || (active && !isHome)) return;
    const timer = window.setTimeout(() => {
      void invoke("browser_action", { label: labelRef.current, action: "suspend" }).catch(reason => {
        console.warn("Browser suspension unavailable", reason);
      });
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [ready, active, isHome, viewGeneration]);

  useEffect(() => () => {
    const { leftTabs, rightTabs } = useWorkspaceStore.getState();
    if (![...leftTabs, ...rightTabs].some(item => item.id === tab.id)) {
      finishBrowserOpen(tab.id, new Error("新网页已关闭。"));
    }
    const retainedLabels = historyEntries.current.filter(label => label !== BROWSER_HOME);
    for (const label of retainedLabels) {
      void invoke("browser_action", { label, action: "close" }).catch(reason => {
        console.warn("[memory] browser-close-failed", { label, reason: String(reason) });
      });
    }
    historyEntries.current = [];
    viewPages.current.clear();
    nativeStepsToHome.current.clear();
    pendingView.current = undefined;
  }, [tab.id]);

  useEffect(() => { syncLayout.current(); }, [active, error, isHome]);

  useEffect(() => {
    let disposed = false;
    setReady(false);
    let cleanupLayout: (() => void) | undefined;
    let unlisten: (() => void) | undefined;
    let unlistenTitle: (() => void) | undefined;
    let unlistenNewTab: (() => void) | undefined;
    let unlistenFullscreen: (() => void) | undefined;
    let unlistenLoad: (() => void) | undefined;
    let unlistenFocus: (() => void) | undefined;
    let fullscreen = false;
    const request = pendingView.current;
    const urlToLoad = request?.url ?? initialUrl;
    const { label, warm, loaded } = request ?? reserveBrowser(urlToLoad);
    const focusOnCreate = browserOpenFocusOnCreate(tab.id);
    const setupStarted = performance.now();
    const logStage = (stage: string, started: number, details = "") => {
      if (stage !== "editor-ready") return;
      console.info("[browser]", `label=${label}`, `stage=${stage}`, `elapsed_ms=${Math.round(performance.now() - started)}`, details);
    };
    pendingView.current = undefined;
    if (!historyEntries.current.includes(label)) {
      if (!request && historyEntries.current.length === 0) {
        const savedHome = tab.browser!.homeHistory;
        if (savedHome?.direction === "forward" || (!isHome && tab.browser!.openedFromNavigationHome)) {
          historyEntries.current.push(BROWSER_HOME);
        }
        historyEntries.current.push(label);
        if (savedHome && savedHome.direction !== "forward") historyEntries.current.push(BROWSER_HOME);
        historyIndex.current = isHome ? historyEntries.current.indexOf(BROWSER_HOME) : historyEntries.current.indexOf(label);
      } else {
        const index = request?.index ?? historyEntries.current.length;
        historyEntries.current.splice(index, 0, label);
        historyIndex.current = index;
      }
      viewPages.current.set(label, {
        url: urlToLoad, title: isHome ? tab.browser!.homeHistory!.title : tab.title,
        documentTitle: isHome ? undefined : tab.browser!.documentTitle,
        initialNavigation: !loaded && urlToLoad !== "about:blank" ? {} : undefined,
      });
    }
    labelRef.current = label;
    setNativeHistory({ back: false, forward: false });
    const setup = async () => {
      const listenersStarted = performance.now();
      let historyRequest = 0;
      const updateNativeHistory = () => {
        const request = ++historyRequest;
        void invoke<{ back: boolean; forward: boolean }>("browser_history", { label }).then(history => {
          if (!disposed && labelRef.current === label && request === historyRequest) setNativeHistory(history);
        }).catch(() => {});
      };
      refreshNativeHistory.current = updateNativeHistory;
      const updatePage = (url: string, title?: string, { loaded = false, newDocument = false }: {
        loaded?: boolean; newDocument?: boolean;
      } = {}) => {
        if (disposed) return;
        const page = viewPages.current.get(label);
        if (page?.initialNavigation) {
          // 初次导航完成前，保留目标地址和会话中的标题。
          if (!loaded || url === "about:blank") {
            if (title !== undefined && url !== "about:blank") page.initialNavigation.title = { url, value: title };
            return;
          }
          const pendingTitle = page.initialNavigation.title;
          if (pendingTitle?.url === url) title = pendingTitle.value;
        }
        const previousTitle = page?.title ?? tab.title;
        const replaceDocument = newDocument || Boolean(page?.initialNavigation);
        const documentTitle = resolveDocumentTitle(page?.documentTitle, title, replaceDocument);
        viewPages.current.set(label, { url, title: title ?? previousTitle, documentTitle, reloadQueued: page?.reloadQueued });
        currentUrl.current = url;
        if (!editingRef.current) setAddress(url === "about:blank" ? "" : url);
        updateNativeHistory();
        useWorkspaceStore.setState(state => ({
          leftTabs: updateBrowserTabs(state.leftTabs, tab.id, url, title, replaceDocument),
          rightTabs: updateBrowserTabs(state.rightTabs, tab.id, url, title, replaceDocument),
        }));
      };
      unlisten = await getCurrentWindow().listen<string | { url: string; newDocument: boolean }>(`browser-url-${label}`, event => {
        const { payload } = event;
        if (typeof payload === "string") {
          updatePage(payload);
          return;
        }
        const initialNavigation = viewPages.current.get(label)?.initialNavigation;
        if (initialNavigation) {
          if (payload.newDocument) initialNavigation.title = undefined;
          else if (initialNavigation.title) initialNavigation.title.url = payload.url;
        }
        updatePage(payload.url, undefined, { newDocument: payload.newDocument });
      });
      if (disposed) { unlisten(); return; }
      unlistenTitle = await getCurrentWindow().listen<{ url: string; title: string }>(`browser-title-${label}`, event => {
        updatePage(event.payload.url, event.payload.title);
      });
      if (disposed) { unlistenTitle(); return; }
      unlistenNewTab = await getCurrentWindow().listen<string | { url: string; background: boolean }>(`browser-new-tab-${label}`, event => {
        if (disposed) return;
        const background = typeof event.payload !== "string" && event.payload.background;
        const url = new URL(typeof event.payload === "string" ? event.payload : event.payload.url);
        if (!['http:', 'https:', 'chrome-extension:'].includes(url.protocol)) return;
        const state = useWorkspaceStore.getState();
        if (!background) state.setFocusedPane(pane);
        const id = `browser:${crypto.randomUUID()}`;
        state.openTab({
          id, path: id, title: url.hostname,
          browser: { root: browserRoot, url: url.href, gdMusicProfile, automation },
        }, { background, pane });
      });
      if (disposed) { unlistenNewTab(); return; }
      unlistenFullscreen = await getCurrentWindow().listen<boolean>(`browser-fullscreen-${label}`, event => {
        if (!disposed) { fullscreen = event.payload; syncLayout.current(); }
      });
      if (disposed) { unlistenFullscreen(); return; }
      unlistenLoad = await getCurrentWindow().listen<{ error: string; loadedUrl?: string }>(`browser-load-result-${label}`, event => {
        if (disposed) return;
        setError(event.payload.error);
        if (event.payload.loadedUrl && viewPages.current.get(label)?.initialNavigation) {
          updatePage(event.payload.loadedUrl, undefined, { loaded: true });
        }
      });
      if (disposed) { unlistenLoad(); return; }
      logStage("listeners-ready", listenersStarted);
      const nativeStarted = performance.now();
      if (warm && !loaded) {
        await invoke("browser_action", { label, action: "navigate", url: urlToLoad });
      } else if (!warm) await invoke("create_browser", {
        label, url: urlToLoad, suppressInitialDownloads: !!tab.suppressInitialDownloads,
        profile: gdMusicProfile ? "gdMusic" : undefined,
        automation, focusOnCreate,
      });
      logStage(warm ? (loaded ? "reuse-view" : "navigate-view") : "create-view", nativeStarted, `url=${browserDiagnosticUrl(tab.browser!.url)}`);
      if (disposed) {
        if (!historyEntries.current.includes(label)) await invoke("browser_action", { label, action: "close" });
        return;
      }
      if (loaded) {
        const syncStarted = performance.now();
        await invoke("browser_action", { label, action: "sync" });
        logStage("sync-view", syncStarted);
      }
      // 原生创建或同步尚未完成时，组件可能已经关闭，
      // 或已启用另一个保留视图。
      if (disposed) return;
      switching.current = false;
      setReady(true);
      finishBrowserOpen(tab.id);
      updateNativeHistory();
      logStage("editor-ready", setupStarted, `url=${browserDiagnosticUrl(tab.browser!.url)}`);
      const page = viewPages.current.get(label);
      if (page?.reloadQueued) {
        page.reloadQueued = false;
        const retryUrl = page.initialNavigation ? page.url : undefined;
        void invoke("browser_action", { label, action: retryUrl ? "navigate" : "reload", url: retryUrl }).catch(reason => {
          if (!disposed) setError(String(reason));
        });
      }
      let previousX = NaN, previousY = NaN, previousWidth = NaN, previousHeight = NaN;
      let previousVisible: boolean | undefined;
      let previousReason: string | undefined;
      let frame: number | undefined;
      let fallback: number | undefined;
      let pending = false;
      let dirty = false;
      const overlaySelector = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-dnd-dragging="true"], [data-mirror-fullscreen="true"], .plyr--fullscreen-fallback';
      const layout = () => {
        if (disposed) return;
        if (pending) { dirty = true; return; }
        const rect = host.current?.getBoundingClientRect();
        if (!rect) return;
        // 原生视图位于 HTML 上方，应用菜单或对话框打开时需隐藏它们。
        const onHome = isHomeRef.current || homeTransitioning.current;
        const active = activeRef.current && !onHome;
        const { visible, reason: visibilityReason, documentHidden } = browserVisibility(active, rect.width, rect.height);
        const reason = onHome ? "navigation-home" : visibilityReason;
        const { x, y, width, height } = rect;
        if (x === previousX && y === previousY && width === previousWidth
          && height === previousHeight && visible === previousVisible && reason === previousReason) return;
        previousX = x; previousY = y;
        previousWidth = width; previousHeight = height;
        previousVisible = visible;
        previousReason = reason;
        pending = true;
        void invoke("browser_layout", {
          label, pane, revision: ++layoutRevision, active, x, y, width, height, visible, reason, documentHidden,
        }).catch(reason => {
          previousX = NaN;
          if (!disposed) setError(String(reason));
        }).finally(() => {
          pending = false;
          if (dirty) { dirty = false; scheduleLayout(); }
        });
      };
      const scheduleLayout = () => {
        if (disposed || frame !== undefined) return;
        const run = () => {
          if (frame !== undefined) cancelAnimationFrame(frame);
          if (fallback !== undefined) window.clearTimeout(fallback);
          frame = undefined; fallback = undefined;
          layout();
        };
        frame = requestAnimationFrame(run);
        // 隐藏的 HTML 文档可能暂停动画帧，
        // 即使其原生浏览器标签页需要重新显示。
        fallback = window.setTimeout(run, 100);
      };
      const restoreLayout = () => { previousX = NaN; scheduleLayout(); };
      const onResize = () => fullscreen ? restoreLayout() : scheduleLayout();
      syncLayout.current = restoreLayout;
      const resizeObserver = new ResizeObserver(scheduleLayout);
      if (host.current) resizeObserver.observe(host.current);
      const containsOverlay = (node: Node) => node instanceof Element && (node.matches(overlaySelector) || node.querySelector(overlaySelector));
      const overlayObserver = new MutationObserver(records => {
        if (records.some(record => record.type === "attributes"
          || Array.from(record.addedNodes).some(containsOverlay)
          || Array.from(record.removedNodes).some(containsOverlay))) scheduleLayout();
      });
      overlayObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["role", "data-dnd-dragging", "data-mirror-fullscreen", "data-panel-menu", "class", "style", "hidden", "data-state"] });
      window.addEventListener("resize", onResize);
      window.addEventListener("focus", restoreLayout);
      window.addEventListener("pageshow", restoreLayout);
      document.addEventListener("visibilitychange", restoreLayout);
      document.addEventListener("fullscreenchange", restoreLayout);
      cleanupLayout = () => {
        syncLayout.current = () => {};
        if (frame !== undefined) cancelAnimationFrame(frame);
        if (fallback !== undefined) window.clearTimeout(fallback);
        resizeObserver.disconnect();
        overlayObserver.disconnect();
        window.removeEventListener("resize", onResize);
        window.removeEventListener("focus", restoreLayout);
        window.removeEventListener("pageshow", restoreLayout);
        document.removeEventListener("visibilitychange", restoreLayout);
        document.removeEventListener("fullscreenchange", restoreLayout);
      };
      scheduleLayout();
      unlistenFocus = await getCurrentWindow().onFocusChanged(event => {
        if (!disposed && event.payload) restoreLayout();
      }).catch(reason => { console.warn("Browser focus observer unavailable", reason); return undefined; });
      if (disposed) unlistenFocus?.();
    };
    void setup().catch(reason => {
      console.error("[browser]", `label=${label}`, "stage=setup-failed", `elapsed_ms=${Math.round(performance.now() - setupStarted)}`, reason);
      void invoke("browser_action", { label, action: "close" }).catch(() => {});
      if (!disposed) {
        switching.current = false;
        setError(String(reason));
        finishBrowserOpen(tab.id, new Error(String(reason)));
      }
    });
    return () => {
      disposed = true;
      refreshNativeHistory.current = () => {};
      cleanupLayout?.();
      unlisten?.();
      unlistenTitle?.();
      unlistenNewTab?.();
      unlistenFullscreen?.();
      unlistenLoad?.();
      unlistenFocus?.();
      // 启用预加载视图时，保留此前的原生历史记录。
      // 所有保留视图均由组件卸载清理逻辑销毁。
      if (historyEntries.current.includes(label)) {
        void hideBrowser(label, pane, "effect-cleanup").catch(() => {});
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 此处仅在视图身份变化时创建原生资源；URL、标题和下载初始值不能触发重建，导航由独立操作处理。
  }, [tab.id, browserRoot, viewGeneration, pane]);

  const setTabPage = (url: string, title: string, homeHistory?: NonNullable<Tab["browser"]>["homeHistory"], documentTitle?: string) => {
    const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser
      ? { ...item, title, browser: { ...item.browser, url, homeHistory, documentTitle } }
      : item);
    useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
  };
  const closeForwardViews = () => {
    for (const label of historyEntries.current.splice(historyIndex.current + 1)) {
      if (label === BROWSER_HOME) continue;
      viewPages.current.delete(label);
      nativeStepsToHome.current.delete(label);
      void invoke("browser_action", { label, action: "close" }).catch(() => {});
    }
  };
  const showHome = async (index?: number) => {
    if (homeTransitioning.current || switching.current) return;
    homeTransitioning.current = true;
    try {
      const label = labelRef.current;
      await hideBrowser(label, pane, "navigation-home");
      const previous = historyIndex.current;
      if (index === undefined) {
        closeForwardViews();
        historyEntries.current.push(BROWSER_HOME);
        nativeStepsToHome.current.set(label, 0);
      }
      historyIndex.current = index ?? previous + 1;
      const page = viewPages.current.get(label) ?? { url: currentUrl.current, title: tab.title };
      setTabPage(BROWSER_HOME, "导航", {
        url: page.url, title: page.title,
        direction: historyIndex.current < previous ? "forward" : undefined,
      });
      setError("");
    } catch (reason) { setError(String(reason)); }
    finally {
      homeTransitioning.current = false;
      syncLayout.current();
    }
  };

  const activate = (view: NonNullable<typeof pendingView.current>) => {
    switching.current = true;
    setReady(false);
    pendingView.current = view;
    setViewGeneration(value => value + 1);
  };
  const moveToHistoryEntry = async (index: number) => {
    const label = historyEntries.current[index];
    if (label === BROWSER_HOME) {
      await showHome(index);
      return;
    }
    const page = viewPages.current.get(label);
    if (!page) return;
    historyIndex.current = index;
    if (label !== labelRef.current) activate({ label, warm: true, loaded: true, url: page.url });
    currentUrl.current = page.url;
    setAddress(page.url === "about:blank" ? "" : page.url);
    setTabPage(page.url, page.title, undefined, page.documentTitle);
  };

  const action = async (name: string, url?: string) => {
    try {
      if (homeTransitioning.current || movingHistory.current) return;
      const page = viewPages.current.get(labelRef.current);
      if (name === "reload" && !ready && !error) {
        if (page) page.reloadQueued = true;
        return;
      }
      if (switching.current) return;
      if (name === "reload" && !ready && error) {
        setError("");
        switching.current = true;
        const oldLabel = labelRef.current;
        const oldIndex = historyEntries.current.indexOf(oldLabel);
        if (oldIndex !== -1) {
          historyEntries.current.splice(oldIndex, 1);
          historyIndex.current = oldIndex - 1;
        }
        if (oldLabel) {
          void invoke("browser_action", { label: oldLabel, action: "close" }).catch(reason => {
            console.warn("[memory] browser-close-failed", { label: oldLabel, reason: String(reason) });
          });
        }
        const retryUrl = viewPages.current.get(oldLabel)?.url ?? currentUrl.current;
        viewPages.current.delete(oldLabel);
        nativeStepsToHome.current.delete(oldLabel);
        pendingView.current = { ...reserveBrowser(retryUrl), url: retryUrl, index: Math.max(0, oldIndex) };
        setViewGeneration(value => value + 1);
        return;
      }
      setError("");
      if (name === "back" || name === "forward") {
        const forward = name === "forward";
        const index = historyIndex.current + (forward ? 1 : -1);
        const next = historyEntries.current[index];
        const label = labelRef.current;
        movingHistory.current = true;
        try {
          if (isHome) {
            if (next) await moveToHistoryEntry(index);
            return;
          }
          const hasHomeAfterPage = historyEntries.current[historyIndex.current + 1] === BROWSER_HOME;
          const steps = nativeStepsToHome.current.get(label) ?? 0;
          // 从网页打开导航页时，该网页原有的前进记录已被新的导航分支替代。
          const atHomeBoundary = forward && hasHomeAfterPage && steps === 0;
          const available = !atHomeBoundary
            && (await invoke<{ back: boolean; forward: boolean }>("browser_history", { label }))[forward ? "forward" : "back"];
          if (available) {
            await invoke("browser_action", { label, action: name });
            if (hasHomeAfterPage) nativeStepsToHome.current.set(label, steps + (forward ? -1 : 1));
            refreshNativeHistory.current();
          } else if (next) {
            await moveToHistoryEntry(index);
          }
        } finally {
          movingHistory.current = false;
        }
        return;
      }
      if (name === "navigate" && url) {
        closeForwardViews();
        nativeStepsToHome.current.delete(labelRef.current);
        if (isHome) {
          const title = new URL(url).hostname;
          activate({ ...reserveBrowser(url), url });
          currentUrl.current = url;
          setAddress(url);
          setTabPage(url, title);
          return;
        }
        if (page?.initialNavigation) {
          page.url = url;
          page.initialNavigation = {};
          currentUrl.current = url;
        }
        setTabPage(currentUrl.current, tab.title, undefined, page?.documentTitle);
      }
      // 重定向失败时，原生视图可能仍停留在此前的文档。
      let retryUrl: string | undefined;
      if (name === "reload") {
        if (page?.initialNavigation) retryUrl = page.url;
        else if (error && currentUrl.current !== "about:blank") retryUrl = currentUrl.current;
      }
      await invoke("browser_action", { label: labelRef.current, action: retryUrl ? "navigate" : name, url: retryUrl ?? url });
      refreshNativeHistory.current();
    } catch (reason) { setError(String(reason)); }
  };
  const openNavigationUrl = (value: string, newTab = false) => {
    try {
      const url = new URL(value);
      if (!["https:", "http:", "chrome-extension:"].includes(url.protocol)) throw new Error("请输入网页或扩展页面地址");
      if (!newTab) {
        void action("navigate", url.href);
        return;
      }
      const state = useWorkspaceStore.getState();
      state.setFocusedPane(pane);
      const id = `browser:${crypto.randomUUID()}`;
      state.openTab({ id, path: id, title: url.hostname, browser: { root: browserRoot, url: url.href, gdMusicProfile, automation } });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请输入有效的网址"); }
  };
  const navigateFromHome = (value: string) => {
    try {
      openNavigationUrl(validateBrowserAddress(value));
      setHomeAddress("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请输入有效的网址"); }
  };
  const navigate = (value: string) => {
    if (!ready) return;
    try {
      const input = validateBrowserAddress(value);
      const url = new URL(input);
      if (!['http:', 'https:', 'chrome-extension:'].includes(url.protocol)) throw new Error("请输入网页或扩展页面地址");
      setAddress(url.href);
      void action("navigate", url.href);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请输入有效的网址"); }
  };

  return <div className={`absolute inset-0 flex flex-col bg-ide-bg ${active ? "" : "hidden"}`}>
    {isHome ? <BrowserToolbar address={homeAddress} currentUrl="" ready extensionsReady={ready} getLabel={() => labelRef.current}
      onAddressChange={setHomeAddress} onNavigate={navigateFromHome} onBack={() => void action("back")} onForward={() => void action("forward")}
      onReload={() => setRefreshKey(value => value + 1)} onHome={() => { setHomeAddress(""); setError(""); setRefreshKey(value => value + 1); }}
      onAutofill={async () => { await action("autofill"); }} onOpenExtensionUrl={async (url, newTab) => { openNavigationUrl(url, newTab); }}
      onExtensionInstalled={async () => { await action("reload"); }}
      canGoBack={ready && historyIndex.current > 0}
      canGoForward={ready && historyIndex.current < historyEntries.current.length - 1} />
      : <BrowserToolbar address={address} currentUrl={currentUrl.current} pageTitle={tab.title} ready getLabel={() => labelRef.current}
        canReload={ready || Boolean(error) || initialUrl !== "about:blank"}
        onAddressChange={setAddress} onNavigate={navigate} onBack={() => void action("back")} onForward={() => void action("forward")}
        onReload={() => void action("reload")} onHome={() => { if (!movingHistory.current) void showHome(); }}
        onAutofill={async () => { await action("autofill"); }}
        onOpenExtensionUrl={async (url, newTab) => {
          if (newTab) openNavigationUrl(url, true);
          else await action("navigate", url);
        }} onExtensionInstalled={async () => { await action("reload"); }}
        onAddressFocus={() => { editingRef.current = true; }} onAddressBlur={() => { editingRef.current = false; }}
        canGoBack={ready && (nativeHistory.back || historyIndex.current > 0)}
        canGoForward={ready && (nativeHistory.forward || historyIndex.current < historyEntries.current.length - 1)} />}
    {error && (isHome ? <div role="status" className="border-b border-ide-panel-border px-3 py-2 text-ui-sm/4 text-ide-status-red">{error}</div>
      : <div data-browser-error role="status" className="px-3 py-2 text-ui-sm/4 text-ide-status-red border-b border-ide-panel-border">{error} <button type="button" className="ml-2 underline" onClick={() => void action("reload")}>重新加载</button> <button type="button" className="ml-2 underline" onClick={() => {
      try {
        const url = new URL(address);
        if (["https:", "http:"].includes(url.protocol)) void openUrl(url.href).catch(reason => setError(String(reason)));
      } catch { setError("请输入有效的网页地址"); }
    }}>在系统浏览器中打开</button></div>)}
    <div className={isHome ? "hidden" : ""}><BrowserDownloads labels={historyEntries.current.filter(label => label !== BROWSER_HOME)} /></div>
    {isHome && <div className="min-h-0 flex-1"><NavigationHome key={refreshKey} onNavigate={openNavigationUrl} /></div>}
    <div ref={host} className={`min-h-0 flex-1 ${isHome ? "hidden" : ""}`}>
      {!ready && !error && <div className="p-4 text-ui-title text-ide-text-muted">正在打开网页…</div>}
    </div>
  </div>;
}
