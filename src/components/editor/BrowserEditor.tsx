import { reserveBrowser } from "@/utils/browserPool";
import { browserVisibility } from "@/utils/browserVisibility";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { MUSIC_HOME, VIDEO_HOME, CHAT_HOME } from "@/stores/workspaceStore";
import { MusicEditor } from "@/components/music/MusicEditor";
import { VideoEditor } from "@/components/video/VideoEditor";
import { ChatEditor } from "@/components/chat/ChatEditor";
import { BrowserDownloads } from "./BrowserDownloads";
import { BrowserToolbar } from "./BrowserToolbar";
import { NavigationHome } from "@/components/navigation/NavigationHome";

export const BROWSER_HOME = "nexusdesk:nav";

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

function updateBrowserTabs(tabs: Tab[], id: string, url: string, title?: string): Tab[] {
  const fallback = new URL(url).hostname || "网页";
  return tabs.map(item => {
    if (item.id !== id || !item.browser) return item;
    if (item.browser.url === BROWSER_HOME && item.browser.homeHistory) {
      return {
        ...item,
        browser: { ...item.browser, homeHistory: {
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
        homeHistory: item.browser.homeHistory?.url === url ? item.browser.homeHistory : undefined,
      },
    };
  });
}

export function BrowserEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  if (!visited && !active) return null;
  if (tab.browser?.url === MUSIC_HOME) return <MusicEditor active={active} />;
  if (tab.browser?.url === VIDEO_HOME) return <VideoEditor active={active} />;
  if (tab.browser?.url === CHAT_HOME) return <ChatEditor active={active} />;
  return tab.browser?.url === BROWSER_HOME && !tab.browser.homeHistory
    ? <NavigationEditor tab={tab} pane={pane} active={active} />
    : <NativeBrowserEditor tab={tab} pane={pane} active={active} />;
}

function NavigationEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const extensionLabel = useRef("");
  const [extensionsReady, setExtensionsReady] = useState(false);
  const [extensionsRequested, setExtensionsRequested] = useState(false);
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    setExtensionsReady(false);
    if (!extensionsRequested) return;
    if (!navigator.userAgent.includes("Windows")) return;
    let isDisposed = false;
    let created = false;
    let unlisten: (() => void) | undefined;
    const label = reserveBrowser("about:blank").label;
    extensionLabel.current = label;
    void (async () => {
      unlisten = await getCurrentWindow().listen<string>(`browser-new-tab-${label}`, event => {
        try {
          const url = new URL(event.payload);
          if (!["http:", "https:", "chrome-extension:"].includes(url.protocol)) return;
          const state = useWorkspaceStore.getState();
          state.setFocusedPane(pane);
          const id = `browser:${crypto.randomUUID()}`;
          state.openTab({ id, path: id, title: url.hostname, browser: { root: tab.browser!.root, url: url.href } });
        } catch { /* Ignore invalid extension pages. */ }
      });
      if (isDisposed) { unlisten(); return; }
      await invoke("create_browser", { label, url: "about:blank", suppressInitialDownloads: true });
      created = true;
      if (isDisposed) await invoke("browser_action", { label, action: "close" });
      else setExtensionsReady(true);
    })().catch(reason => {
      if (!isDisposed) {
        setError(String(reason));
        setExtensionsRequested(false);
      }
      void invoke("browser_action", { label, action: "close" }).catch(() => {});
    });
    return () => {
      isDisposed = true;
      unlisten?.();
      if (created) void invoke("browser_action", { label, action: "close" }).catch(() => {});
      extensionLabel.current = "";
    };
  }, [pane, tab.browser!.root, extensionsRequested]);

  useEffect(() => {
    if (!extensionsReady) return;
    if (active) {
      void invoke("browser_action", { label: extensionLabel.current, action: "resume" }).catch(() => {});
      return;
    }
    const timer = window.setTimeout(() => {
      void invoke("browser_action", { label: extensionLabel.current, action: "suspend" }).catch(() => {});
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [active, extensionsReady]);

  const openUrl = (value: string, newTab = false) => {
    try {
      const url = new URL(value);
      if (!["https:", "http:", "chrome-extension:"].includes(url.protocol)) throw new Error("请输入网页或扩展页面地址");
      const state = useWorkspaceStore.getState();
      state.setFocusedPane(pane);
      if (newTab) {
        const id = `browser:${crypto.randomUUID()}`;
        state.openTab({ id, path: id, title: url.hostname, browser: { root: tab.browser!.root, url: url.href } });
      } else {
        const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser
          ? { ...item, title: url.hostname, browser: { ...item.browser, url: url.href, homeHistory: undefined } }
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
    <BrowserToolbar address={address} currentUrl="" ready extensionsReady={extensionsReady} onRequestExtensions={() => setExtensionsRequested(true)} getLabel={() => extensionLabel.current}
      onAddressChange={setAddress} onNavigate={navigateAddress} onBack={() => {}} onForward={() => {}}
      onReload={() => setRefreshKey(value => value + 1)} onHome={() => { setAddress(""); setError(""); setRefreshKey(value => value + 1); }}
      onAutofill={async () => { if (extensionLabel.current) await invoke("browser_action", { label: extensionLabel.current, action: "autofill" }); }}
      onOpenStore={async url => { openUrl(url); }}
      onExtensionInstalled={async () => { if (extensionLabel.current) await invoke("browser_action", { label: extensionLabel.current, action: "reload" }); }}
      canGoBack={false} canGoForward={false} />
    {error && <div role="status" className="border-b border-ide-panel-border px-3 py-2 text-xs text-red-400">{error}</div>}
    <div className="min-h-0 flex-1"><NavigationHome key={refreshKey} onNavigate={openUrl} /></div>
  </div>;
}

function NativeBrowserEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const isHome = tab.browser!.url === BROWSER_HOME;
  const initialUrl = isHome ? tab.browser!.homeHistory!.url : tab.browser!.url;
  const currentUrl = useRef(initialUrl);
  const activeRef = useRef(active);
  activeRef.current = active && !isHome;
  const [address, setAddress] = useState(initialUrl === "about:blank" ? "" : initialUrl);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [nativeHistory, setNativeHistory] = useState({ back: false, forward: false });
  const [refreshKey, setRefreshKey] = useState(0);
  const [homeAddress, setHomeAddress] = useState("");
  const [networkSummary, setNetworkSummary] = useState({ count: 0, lastUrl: "" });
  const [networkOpen, setNetworkOpen] = useState(false);
  const editingRef = useRef(false);
  const labelRef = useRef("");
  const syncLayout = useRef<() => void>(() => {});
  const refreshNativeHistory = useRef<() => void>(() => {});
  const [viewGeneration, setViewGeneration] = useState(0);
  const pendingView = useRef<ReturnType<typeof reserveBrowser> | undefined>(undefined);
  const retainedViews = useRef<string[]>([]);
  const retainedIndex = useRef(-1);
  const switching = useRef(false);
  const homeTransitioning = useRef(false);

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
    console.info("[memory] browser-editor-unmount", { tab: tab.id, retainedLabels: [...retainedViews.current] });
    for (const label of retainedViews.current) {
      void invoke("browser_action", { label, action: "close" }).catch(reason => {
        console.warn("[memory] browser-close-failed", { label, reason: String(reason) });
      });
    }
    retainedViews.current = [];
    pendingView.current = undefined;
  }, []);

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
    let unlistenNetwork: (() => void) | undefined;
    let fullscreen = false;
    const { label, warm, loaded } = pendingView.current ?? reserveBrowser(initialUrl);
    const setupStarted = performance.now();
    const logStage = (stage: string, started: number, details = "") => {
      console.info("[browser]", `label=${label}`, `stage=${stage}`, `elapsed_ms=${Math.round(performance.now() - started)}`, details);
    };
    pendingView.current = undefined;
    if (!retainedViews.current.includes(label)) {
      retainedViews.current.push(label);
      retainedIndex.current = retainedViews.current.length - 1;
    }
    labelRef.current = label;
    setNativeHistory({ back: false, forward: false });
    console.info("[browser]", `label=${label}`, "stage=open-start", `url=${browserDiagnosticUrl(tab.browser!.url)}`, `warm=${warm}`, `loaded=${loaded ?? false}`);
    const setup = async () => {
      const listenersStarted = performance.now();
      const updateNativeHistory = () => {
        void Promise.all([
          invoke<boolean>("browser_can_go", { label, forward: false }),
          invoke<boolean>("browser_can_go", { label, forward: true }),
        ]).then(([back, forward]) => {
          if (!disposed && labelRef.current === label) setNativeHistory({ back, forward });
        }).catch(() => {});
      };
      refreshNativeHistory.current = updateNativeHistory;
      const updatePage = (url: string, title?: string) => {
        if (disposed) return;
        currentUrl.current = url;
        if (!editingRef.current) setAddress(url === "about:blank" ? "" : url);
        updateNativeHistory();
        useWorkspaceStore.setState(state => ({
          leftTabs: updateBrowserTabs(state.leftTabs, tab.id, url, title),
          rightTabs: updateBrowserTabs(state.rightTabs, tab.id, url, title),
        }));
      };
      unlisten = await getCurrentWindow().listen<string>(`browser-url-${label}`, event => updatePage(event.payload));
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
          browser: { root: tab.browser!.root, url: url.href },
        }, { background, pane });
      });
      if (disposed) { unlistenNewTab(); return; }
      unlistenFullscreen = await getCurrentWindow().listen<boolean>(`browser-fullscreen-${label}`, event => {
        if (!disposed) { fullscreen = event.payload; syncLayout.current(); }
      });
      if (disposed) { unlistenFullscreen(); return; }
      unlistenLoad = await getCurrentWindow().listen<string>(`browser-load-result-${label}`, event => {
        if (!disposed) setError(event.payload);
      });
      if (disposed) { unlistenLoad(); return; }
      if (tab.browser!.monitorNetwork) {
        unlistenNetwork = await getCurrentWindow().listen<{ count: number; lastUrl: string }>(`browser-network-${label}`, event => {
          if (!disposed) setNetworkSummary(event.payload);
        });
      }
      if (disposed) { unlistenNetwork?.(); return; }
      logStage("listeners-ready", listenersStarted);
      const nativeStarted = performance.now();
      if (warm && !loaded) {
        await invoke("browser_action", { label, action: "navigate", url: initialUrl });
      } else if (!warm) await invoke("create_browser", { label, url: initialUrl, suppressInitialDownloads: !!tab.suppressInitialDownloads, monitorNetwork: !!tab.browser!.monitorNetwork });
      logStage(warm ? (loaded ? "reuse-view" : "navigate-view") : "create-view", nativeStarted, `url=${browserDiagnosticUrl(tab.browser!.url)}`);
      if (disposed) {
        if (!retainedViews.current.includes(label)) await invoke("browser_action", { label, action: "close" });
        return;
      }
      if (loaded) {
        const syncStarted = performance.now();
        await invoke("browser_action", { label, action: "sync" });
        logStage("sync-view", syncStarted);
      }
      // The component may have closed or promoted another retained view while
      // native creation/synchronization was still in flight.
      if (disposed) return;
      switching.current = false;
      setReady(true);
      updateNativeHistory();
      logStage("editor-ready", setupStarted, `url=${browserDiagnosticUrl(tab.browser!.url)}`);
      let previousX = NaN, previousY = NaN, previousWidth = NaN, previousHeight = NaN;
      let previousVisible: boolean | undefined;
      let previousReason: string | undefined;
      let frame: number | undefined;
      let fallback: number | undefined;
      let pending = false;
      let dirty = false;
      const overlaySelector = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-dnd-dragging="true"], [data-mirror-fullscreen="true"]';
      const layout = () => {
        if (disposed) return;
        if (pending) { dirty = true; return; }
        const rect = host.current?.getBoundingClientRect();
        if (!rect) return;
        // Native views sit above HTML; hide them while application menus/dialogs are open.
        const active = activeRef.current && !homeTransitioning.current;
        const { visible, reason, documentHidden } = browserVisibility(active, rect.width, rect.height);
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
        // A hidden HTML document can suspend animation frames even though its
        // native browser tab needs to be shown again.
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
        retainedViews.current = retainedViews.current.filter(view => view !== label);
        retainedIndex.current = retainedViews.current.length - 1;
        switching.current = false;
        setError(String(reason));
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
      unlistenNetwork?.();
      unlistenFocus?.();
      // Retain the previous native history when promoting a speculative view.
      // All retained views are destroyed by the component's unmount cleanup.
      if (retainedViews.current.includes(label)) {
        void hideBrowser(label, pane, "effect-cleanup").catch(() => {});
      }
    };
  }, [tab.id, tab.browser!.root, viewGeneration, pane]);

  const returnToPage = () => {
    const history = tab.browser!.homeHistory;
    if (!history) return;
    const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser
      ? { ...item, title: history.title, browser: { ...item.browser, url: history.url } }
      : item);
    useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
    refreshNativeHistory.current();
  };
  const showHome = async () => {
    if (homeTransitioning.current) return;
    homeTransitioning.current = true;
    try {
      await hideBrowser(labelRef.current, pane, "navigation-home");
      const url = currentUrl.current;
      const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser && item.browser.url !== BROWSER_HOME ? {
        ...item,
        title: "导航",
        browser: { ...item.browser, url: BROWSER_HOME, homeHistory: { url, title: item.title } },
      } : item);
      useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
      setError("");
    } catch (reason) { setError(String(reason)); }
    finally {
      homeTransitioning.current = false;
      syncLayout.current();
    }
  };

  const action = async (name: string, url?: string) => {
    try {
      if (switching.current) return;
      if (name === "reload" && !ready && error) {
        setError("");
        switching.current = true;
        setViewGeneration(value => value + 1);
        return;
      }
      setError("");
      if (name === "forward" && tab.browser?.homeHistory) {
        await showHome();
        return;
      }
      const activate = (view: ReturnType<typeof reserveBrowser>) => {
        switching.current = true;
        setReady(false);
        pendingView.current = view;
        setViewGeneration(value => value + 1);
      };
      if (name === "back" || name === "forward") {
        const forward = name === "forward";
        const available = await invoke<boolean>("browser_can_go", { label: labelRef.current, forward });
        const next = retainedIndex.current + (forward ? 1 : -1);
        if (!available && next >= 0 && next < retainedViews.current.length) {
          retainedIndex.current = next;
          activate({ label: retainedViews.current[next], warm: true, loaded: true });
          return;
        }
      }
      if (name === "navigate" && url) {
        const parsedUrl = new URL(url);
        const updateNavigationState = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && item.browser
          ? {
            ...item,
            ...(item.browser.homeHistory || item.browser.url === BROWSER_HOME ? { title: parsedUrl.hostname } : {}),
            browser: { ...item.browser, ...(item.browser.homeHistory || item.browser.url === BROWSER_HOME ? { url } : {}), homeHistory: undefined },
          }
          : item);
        useWorkspaceStore.setState(state => ({ leftTabs: updateNavigationState(state.leftTabs), rightTabs: updateNavigationState(state.rightTabs) }));
        // A new navigation invalidates the retained forward chain.
        for (const old of retainedViews.current.splice(retainedIndex.current + 1)) {
          void invoke("browser_action", { label: old, action: "close" }).catch(() => {});
        }
      }
      // Failed redirects can leave the native view on its previous document.
      const retryUrl = name === "reload" && error ? address : undefined;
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
      state.openTab({ id, path: id, title: url.hostname, browser: { root: tab.browser!.root, url: url.href } });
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
      onAddressChange={setHomeAddress} onNavigate={navigateFromHome} onBack={returnToPage} onForward={() => {}}
      onReload={() => setRefreshKey(value => value + 1)} onHome={() => { setHomeAddress(""); setError(""); setRefreshKey(value => value + 1); }}
      onAutofill={async () => { await action("autofill"); }} onOpenStore={async url => { openNavigationUrl(url); }}
      onExtensionInstalled={async () => { await action("reload"); }} canGoBack={ready} canGoForward={false} />
      : <BrowserToolbar address={address} currentUrl={currentUrl.current} pageTitle={tab.title} ready getLabel={() => labelRef.current}
        onAddressChange={setAddress} onNavigate={navigate} onBack={() => void action("back")} onForward={() => void action("forward")}
        onReload={() => void action("reload")} onHome={() => { void showHome(); }}
        onAutofill={async () => { await action("autofill"); }}
        onOpenStore={async url => { await action("navigate", url); }} onExtensionInstalled={async () => { await action("reload"); }}
        onAddressFocus={() => { editingRef.current = true; }} onAddressBlur={() => { editingRef.current = false; }}
        canGoBack={ready && (nativeHistory.back || retainedIndex.current > 0)}
        canGoForward={ready && (!!tab.browser?.homeHistory || nativeHistory.forward || retainedIndex.current < retainedViews.current.length - 1)} />}
    {!isHome && tab.browser!.monitorNetwork && <div className="flex items-center gap-2 border-b border-ide-panel-border px-3 py-1 text-[11px] text-gray-500">
      <button type="button" className="shrink-0 whitespace-nowrap hover:text-white" aria-expanded={networkOpen} onClick={() => setNetworkOpen(value => !value)}>网络请求 · {networkSummary.count}</button>
      {networkOpen && <><button type="button" className="shrink-0 whitespace-nowrap hover:text-white" onClick={() => void invoke("browser_network_clear", { label: labelRef.current }).then(() => setNetworkSummary({ count: 0, lastUrl: "" }))}>清空</button>
        <button type="button" className="shrink-0 whitespace-nowrap hover:text-white" onClick={() => void invoke<string>("browser_network_export_har", { label: labelRef.current }).then(har => {
          const url = URL.createObjectURL(new Blob([har], { type: "application/json" }));
          const anchor = document.createElement("a"); anchor.href = url; anchor.download = `network-${new Date().toISOString().replace(/[:.]/g, "-")}.har`; anchor.click(); URL.revokeObjectURL(url);
        }).catch(reason => setError(String(reason)))}>导出 HAR</button>
        <span className="ml-auto min-w-0 truncate" title={networkSummary.lastUrl || "尚无请求"}>{networkSummary.lastUrl || "尚无请求"}</span></>}
    </div>}
    {error && (isHome ? <div role="status" className="border-b border-ide-panel-border px-3 py-2 text-xs text-red-400">{error}</div>
      : <div data-browser-error role="status" className="px-3 py-2 text-xs text-red-400 border-b border-ide-panel-border">{error} <button type="button" className="ml-2 underline" onClick={() => void action("reload")}>重新加载</button> <button type="button" className="ml-2 underline" onClick={() => {
      try {
        const url = new URL(address);
        if (["https:", "http:"].includes(url.protocol)) void openUrl(url.href).catch(reason => setError(String(reason)));
      } catch { setError("请输入有效的网页地址"); }
    }}>在系统浏览器中打开</button></div>)}
    <div className={isHome ? "hidden" : ""}><BrowserDownloads labels={retainedViews.current} /></div>
    {isHome && <div className="min-h-0 flex-1"><NavigationHome key={refreshKey} onNavigate={openNavigationUrl} /></div>}
    <div ref={host} className={`min-h-0 flex-1 ${isHome ? "hidden" : ""}`}>
      {!ready && !error && <div className="p-4 text-sm text-gray-500">正在打开网页…</div>}
    </div>
  </div>;
}
