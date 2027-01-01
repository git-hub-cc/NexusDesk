import { useGlobalPreference } from "@/hooks/usePersistentState";
import { EXIT_MIRROR_FULLSCREEN, type ExitMirrorFullscreenEvent } from "@/hooks/useEditorFullscreen";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as DropdownMenu from "@/utils/nativeDropdownMenu";
import { ArrowLeft, House, Square, Power, RefreshCw, Usb, Maximize, FolderOpen, History, Package, Wifi, Plug, Unplug, Move, Pin, X } from "lucide-react";
import { PanelErrorBoundary } from "@/components/AppErrorBoundary";
import { refreshAndroidDevices, refreshMirrorAudioRoute, registerMirrorAudio, restoreMirrorAudio, toggleMirrorPhoneAudio, useAndroidTabAudioStore, watchAndroidDevices, type AndroidDevice, type MirrorAudioMode, type MirrorAudioRoute } from "@/stores/androidTabAudioStore";
import { MirrorAudio } from "./mirrorAudio";
import { createMirrorInitialPageTracker } from "./mirrorInitialPage";
import { MirrorVideoMetrics, TimingSamples, readMirrorVideoPacket } from "./mirrorVideoMetrics";
import { AndroidFileManager } from "./AndroidFileManager";
import { AndroidAppManager } from "./AndroidAppManager";
import { AndroidRecentApps } from "./AndroidRecentApps";

type Device = AndroidDevice;
const connectionMethods = {
  usb: { label: "USB", Icon: Usb },
  wifi: { label: "Wi-Fi", Icon: Wifi },
} as const;
type ConnectionMethod = keyof typeof connectionMethods;
type RememberedWifiDevice = { endpoint: string; physicalSerial: string };

function normalizeRememberedWifiDevice(value: unknown): RememberedWifiDevice | null {
  if (!value || typeof value !== "object" || !("endpoint" in value) || !("physicalSerial" in value)) return null;
  const { endpoint, physicalSerial } = value;
  return typeof endpoint === "string" && /^(?:\d{1,3}\.){3}\d{1,3}:5555$/.test(endpoint)
    && typeof physicalSerial === "string" && physicalSerial.length > 0 ? { endpoint, physicalSerial } : null;
}

function getConnectionMethod(serial: string): ConnectionMethod {
  return serial.includes(":") || serial.includes("._adb-tls-connect._tcp") ? "wifi" : "usb";
}

type PointerDiagnostics = {
  moves: number;
  queuedMoves: number;
  maxDistance: number;
  startedAt: number;
  queueWaitMs: number;
  down?: { queuedAt: number; startedAt?: number; completedAt?: number };
  up?: { queuedAt: number; startedAt?: number; completedAt?: number };
  cancelReason?: string;
};
const pointerDiagnosticsKey = "nexusdesk.debug.androidPointer";
const emptyDevices: Device[] = [];
const clipboardSubscribers = new Set<(text: string) => void>();
let stopClipboardMonitor: (() => void) | undefined;
let watchDesktopClipboard: Promise<void> | undefined;
let readDesktopClipboard: (() => void) | undefined;

function subscribeDesktopClipboard(subscriber: (text: string) => void) {
  clipboardSubscribers.add(subscriber);
  if (!stopClipboardMonitor) {
    let stopped = false;
    let reading = false;
    let changed = false;
    let unlisten: (() => void) | undefined;
    let fallback: ReturnType<typeof setInterval> | undefined;
    let retry: number | undefined;
    let failures = 0;
    const read = async () => {
      if (stopped) return;
      if (reading) { changed = true; return; }
      if (retry !== undefined) window.clearTimeout(retry);
      retry = undefined;
      reading = true;
      try {
        do {
          changed = false;
          const text = await invoke<string>("read_text_clipboard");
          if (stopped) return;
          failures = 0;
          clipboardSubscribers.forEach(listener => listener(text));
        } while (changed);
      } catch (error) {
        console.warn("[android-mirror][clipboard] read failed", error);
        if (!stopped && failures++ < 3) {
          retry = window.setTimeout(() => { void read(); }, 100 * failures);
        }
      } finally {
        reading = false;
      }
    };
    readDesktopClipboard = read;
    window.addEventListener("focus", read);
    void (async () => {
      try {
        unlisten = await getCurrentWindow().listen("desktop-clipboard-changed", read);
        if (stopped) { unlisten(); return; }
        watchDesktopClipboard ??= invoke<void>("watch_desktop_clipboard").catch(error => {
          watchDesktopClipboard = undefined;
          throw error;
        });
        await watchDesktopClipboard;
      } catch {
        if (!stopped) fallback = setInterval(() => { void read(); }, 700);
      }
      await read();
    })();
    stopClipboardMonitor = () => {
      stopped = true;
      unlisten?.();
      window.removeEventListener("focus", read);
      if (fallback !== undefined) clearInterval(fallback);
      if (retry !== undefined) window.clearTimeout(retry);
      readDesktopClipboard = undefined;
    };
  } else {
    readDesktopClipboard?.();
  }
  return () => {
    clipboardSubscribers.delete(subscriber);
    if (!clipboardSubscribers.size) {
      stopClipboardMonitor?.();
      stopClipboardMonitor = undefined;
    }
  };
}

function clipboardTextStats(text: string) {
  return {
    utf16Length: text.length,
    utf8Bytes: new TextEncoder().encode(text).length,
    cr: text.split("\r").length - 1,
    lf: text.split("\n").length - 1,
    crlf: text.split("\r\n").length - 1,
    spaces: text.split(" ").length - 1,
    tabs: text.split("\t").length - 1,
  };
}
const mirrorIdleMs = 3000;
const mirrorRefreshTimeoutMs = 6000;
const mirrorProbeIntervalMs = 2000;
const mirrorStatusLabels = {
  waiting: "等待画面",
  streaming: "传输中",
  idle: "画面静止 · 设备在线",
  stalled: "画面未更新",
  refreshing: "正在重新获取画面",
  disconnected: "连接中断",
};
type MirrorVideoStatus = keyof typeof mirrorStatusLabels;
type MirrorTransfer = {
  ready: boolean;
  visibleSince: number;
  lastPacketAt: number;
  lastFrameAt: number;
  lastProbeAt: number;
  probePending: boolean;
  probeFailures: number;
  recoveryPendingAt: number;
  recoveryFailures: number;
  lastResponseAt: number;
  refreshAt: number;
};
type Connection = { audioRoute?: MirrorAudioRoute; secondaryAudioApps?: string; appliedSecondaryAudioApps?: string; secondaryAudioUpdatesUnavailable?: boolean; unregisterAudio?: () => void; audioPending?: boolean; audioGeneration: number; id: string; serial: string; transportId?: number | null; startup?: Promise<unknown>; stopRequested?: Promise<void>; decoder?: VideoDecoder; worker?: Worker; initialPageTracker?: ReturnType<typeof createMirrorInitialPageTracker>; backPending?: boolean; audio?: MirrorAudio; config: Uint8Array; waiting: boolean; ended: boolean; queue: Promise<unknown>; statsTimer: ReturnType<typeof setInterval> | 0; transfer: MirrorTransfer };

function emptyReceiveStats() {
  return { packets: 0, bytes: 0, config: 0, key: 0, delta: 0, waitingDrop: 0, forwarded: 0, audioPackets: 0 };
}
type GestureAction = "up" | "down" | "left" | "right" | "tap";
type GestureRunOutcome = "completed" | "cancelled" | "noMovement";
type SwipePoint = { x: number; y: number };
type SwipePlacement = { center?: SwipePoint; start?: SwipePoint };
type Gesture = { id: number; connection: Connection; action: GestureAction; cancelled: boolean; pendingTaps: number; pendingSwipe?: { action: GestureAction; placement: SwipePlacement } };

const gestureShortcuts = new Map<string, { action: GestureAction; androidKeyCode: number }>([
  ["ArrowUp", { action: "up", androidKeyCode: 19 }],
  ["ArrowDown", { action: "down", androidKeyCode: 20 }],
  ["ArrowLeft", { action: "left", androidKeyCode: 21 }],
  ["ArrowRight", { action: "right", androidKeyCode: 22 }],
  [" ", { action: "tap", androidKeyCode: 62 }],
]);
const gestureShortcutExcludedTargets = '.explorer-tree, input, textarea, select, button, [role="button"], [contenteditable]:not([contenteditable="false"]), [role="dialog"]';

function pointerSwipeCenter(
  target: HTMLCanvasElement | null,
  position: { clientX: number; clientY: number } | null,
): SwipePoint | undefined {
  if (!target || !position) return;
  const { clientX, clientY } = position;
  if (document.elementFromPoint(clientX, clientY) !== target) return;
  return normalizedSwipePoint(target.getBoundingClientRect(), clientX, clientY);
}

function normalizedSwipePoint(rect: DOMRect, clientX: number, clientY: number): SwipePoint {
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height,
  };
}

const swipeDistancePx = 50;
const holdDelayMs = 300;

function swipeThreshold(rect: DOMRect) {
  return Math.max(12, Math.min(40, Math.min(rect.width, rect.height) * 0.04));
}

function touchMessage(x: number, y: number, width: number, height: number, action: number): Uint8Array {
  const bytes = new Uint8Array(32); bytes[0] = 2; bytes[1] = action;
  const view = new DataView(bytes.buffer);
  view.setBigUint64(2, 0xffffffffffffffffn);
  view.setUint32(10, Math.max(0, Math.min(width - 1, Math.round(x))));
  view.setUint32(14, Math.max(0, Math.min(height - 1, Math.round(y))));
  view.setUint16(18, width); view.setUint16(20, height);
  view.setUint16(22, action === 1 ? 0 : 65535);
  view.setUint32(24, action === 2 ? 0 : 1); view.setUint32(28, action === 1 ? 0 : 1);
  return bytes;
}
function codecFromConfig(data: Uint8Array): string | undefined {
  for (let i = 0; i + 7 < data.length; i++) {
    const prefix = data[i] === 0 && data[i + 1] === 0
      ? data[i + 2] === 1 ? 3 : data[i + 2] === 0 && data[i + 3] === 1 ? 4 : 0 : 0;
    if (prefix && (data[i + prefix] & 31) === 7) {
      return `avc1.${Array.from(data.slice(i + prefix + 1, i + prefix + 4), b => b.toString(16).padStart(2, "0")).join("")}`;
    }
  }
}

export type AndroidAppWindowTarget = { serial: string; maxSize: number };

function minimizeSidebar(open: boolean | null) {
  return open === true ? false : open;
}

export function AndroidMirrorPanel({ active, pane, tabOpen = true, onFullscreenChange, onSessionChange, secondary }: {
  active: boolean;
  pane: "left" | "right";
  tabOpen?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  onSessionChange?: (connected: boolean) => void;
  secondary?: AndroidAppWindowTarget;
}) {
  const discoveredDevices = useAndroidTabAudioStore(state => state.devices);
  const deviceError = useAndroidTabAudioStore(state => state.deviceDiscoveryError);
  const devices = discoveredDevices ?? emptyDevices;
  const selectedSerial = useAndroidTabAudioStore(state => state.deviceSerial);
  const selectedDevice = devices.find(device => device.serial === selectedSerial);
  const [sessionSerial, setSessionSerial] = useState<string | null>(null);
  const serial = secondary?.serial ?? sessionSerial ?? selectedDevice?.serial ?? "";
  const deviceReady = Boolean(secondary) || (!deviceError && devices.some(device => device.serial === serial && device.status === "device"));
  const [preferredMaxSize, setMaxSize] = useGlobalPreference<number>("nexusdesk.android.maxSize", value => value === 720 || value === 1440 ? value : 1080);
  const maxSize = secondary?.maxSize ?? preferredMaxSize;
  const [status, setStatus] = useState<"idle" | "connecting" | "connected" | "stopping">("idle");
  const [videoStatus, setVideoStatus] = useState<MirrorVideoStatus>("waiting");
  const [videoActivity, setVideoActivity] = useState(0);
  const [error, setError] = useState("");
  const [screenPowerPending, setScreenPowerPending] = useState(false);
  const [audioStatus, setAudioStatus] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [wifiBusy, setWifiBusy] = useState(false);
  const [rememberedWifi, setRememberedWifi] = useGlobalPreference("nexusdesk.android.rememberedWifi", normalizeRememberedWifiDevice);
  const wifiRequest = useRef(false);
  const attemptedWifiRestore = useRef<string | null>(null);
  const [preferredMethod, setPreferredMethod] = useState<ConnectionMethod | null>(null);
  const preferredMethodRef = useRef<ConnectionMethod | null>(null);
  const method = serial ? getConnectionMethod(serial) : preferredMethod ?? "usb";
  const { label: methodLabel, Icon: MethodIcon } = connectionMethods[method];
  const methodDevices = devices.filter(device => getConnectionMethod(device.serial) === method);
  const [secondaryBackState, setSecondaryBackState] = useState<"ready" | "checking" | "blocked">("blocked");
  const [atInitialPage, setAtInitialPage] = useState(false);
  const [nativePageChanged, setNativePageChanged] = useState(false);
  const secondaryInputRevision = useRef(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [changingAlwaysOnTop, setChangingAlwaysOnTop] = useState(false);
  const [fullscreenHint, setFullscreenHint] = useState(false);
  const [swipeMode, setSwipeMode] = useState(false);
  const gesture = useRef<Gesture | null>(null);
  const nextGestureId = useRef(0);
  // 首次打开时才挂载，最小化时保留面板内的状态。
  const [filesOpen, setFilesOpen] = useState<boolean | null>(null);
  const [appsOpen, setAppsOpen] = useState<boolean | null>(null);
  const [recentsOpen, setRecentsOpen] = useState<boolean | null>(null);
  const [fps, setFps] = useState(0);
  const frameRate = useRef({ frames: 0, started: 0 });
  const fullscreenRequested = useRef(false);
  const fullscreenQueue = useRef(Promise.resolve());
  const displayWakeQueue = useRef(Promise.resolve());
  const previousWindow = useRef<{ fullscreen: boolean; maximized: boolean } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const mirrorStage = useRef<HTMLDivElement>(null);
  const refreshRequest = useRef(0);
  const refreshPending = useRef(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mousePosition = useRef<{ clientX: number; clientY: number } | null>(null);
  const canvasTransferred = useRef(false);
  const connection = useRef<Connection | null>(null);
  const stopping = useRef<Promise<void> | null>(null);
  const mirrorWorker = useRef<Worker | null>(null);
  const mounted = useRef(false);
  const tabOpenRef = useRef(tabOpen);
  const visible = useRef(active && !document.hidden);
  const pointer = useRef<{ id: number; x: number; y: number; dragged: boolean; swipeStart?: SwipePoint; rightButton: boolean; pendingDown?: Uint8Array; holdTimer?: number } | null>(null);
  const pointerDiagnostics = useRef<PointerDiagnostics | null>(null);
  const pendingMove = useRef<number | null>(null);
  const lastMove = useRef<Uint8Array | null>(null);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const imeInput = useRef<HTMLInputElement>(null);
  const imeComposingRef = useRef(false);
  const imeTextRef = useRef("");
  const imeCommittedRef = useRef("");
  const clipboardSequence = useRef(0n);
  const clipboardKnown = useRef("");
  const [imeOpen, setImeOpen] = useState(false);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const backDisabled = status !== "connected" || Boolean(secondary && (
    secondaryBackState === "checking"
    || (!keyboardVisible && !nativePageChanged && (atInitialPage || secondaryBackState === "blocked"))
  ));
  const checkKeyboardAfterInput = useRef<(() => void) | null>(null);
  const [imeText, setImeText] = useState("");
  const [imePosition, setImePosition] = useState({ x: 50, y: 50 });
  const [phoneAudioEnabled, setPhoneAudioEnabled] = useState(false);
  const tabAudio = useAndroidTabAudioStore(state => state.playback);
  const [audioSwitching, setAudioSwitching] = useState(false);

  useEffect(() => {
    if (secondary || !tabOpen) return;
    const mirrorAudio = {
      enabled: status === "connected" && phoneAudioEnabled,
      busy: status !== "connected" || audioSwitching,
      device: devices.find(device => device.serial === connection.current?.serial)?.model ?? "",
      serial: connection.current?.serial ?? "",
      toggle: () => {
        const current = connection.current;
        if (!current?.audioRoute || current.audioPending) return;
        current.audioPending = true;
        setAudioSwitching(true);
        void toggleMirrorPhoneAudio(current.audioRoute).catch(reason => {
          if (connection.current === current) setError(`切换在手机上外发声音失败：${String(reason)}`);
        }).finally(() => {
          current.audioPending = false;
          if (mounted.current && connection.current === current) setAudioSwitching(false);
        });
      },
    };
    useAndroidTabAudioStore.setState(state => ({
      mirrorAudioByPane: { ...state.mirrorAudioByPane, [pane]: mirrorAudio },
    }));
    return () => {
      if (useAndroidTabAudioStore.getState().mirrorAudioByPane[pane] === mirrorAudio) {
        useAndroidTabAudioStore.setState(state => ({
          mirrorAudioByPane: { ...state.mirrorAudioByPane, [pane]: null },
        }));
      }
    };
  }, [status, phoneAudioEnabled, audioSwitching, devices, pane, secondary, tabOpen]);

  const sendClipboardText = (text: string) => {
    if (!text) return;
    const encoded = new TextEncoder().encode(text);
    console.info("[android-mirror][clipboard] send-pasted-text", clipboardTextStats(text));
    if (encoded.length > (1 << 18) - 14) {
      console.warn("[android-mirror][clipboard] send-pasted-text skipped: clipboard size limit");
      return;
    }
    const bytes = new Uint8Array(14 + encoded.length);
    const view = new DataView(bytes.buffer);
    bytes[0] = 9;
    view.setBigUint64(1, ++clipboardSequence.current);
    bytes[9] = 1;
    view.setUint32(10, encoded.length);
    bytes.set(encoded, 14);
    void send(bytes);
  };
  const sendText = (text: string) => {
    if (!text) return;
    if (text.length > 300 || /[^ -~]/.test(text)) {
      sendClipboardText(text);
      return;
    }
    const encoded = new TextEncoder().encode(text);
    const bytes = new Uint8Array(5 + encoded.length);
    bytes[0] = 1;
    new DataView(bytes.buffer).setUint32(1, encoded.length);
    bytes.set(encoded, 5);
    void send(bytes);
  };
  const sendAndroidBack = async () => {
    const current = connection.current;
    if (!current || current.ended || current.backPending || backDisabled) return;
    if (!secondary) {
      current.queue = current.queue.then(async () => {
        if (current.ended) return;
        await invoke("mirror_main_back", { id: current.id });
        if (connection.current === current) checkKeyboardAfterInput.current?.();
      }).catch(reason => {
        if (connection.current === current) setError(`主屏返回失败：${String(reason)}`);
      });
      return;
    }
    key(4);

    current.backPending = true;
    const revision = ++secondaryInputRevision.current;
    setNativePageChanged(false);
    setSecondaryBackState("checking");
    try {
      await current.queue;
      if (connection.current !== current) return;
      const restored = await invoke<boolean>("android_restore_app_window", { id: current.id });
      if (connection.current !== current) return;
      if (restored) {
        current.initialPageTracker?.reset();
        current.worker?.postMessage({ type: "reset-initial-page", id: current.id });
        setAtInitialPage(true);
        setKeyboardVisible(false);
      } else {
        const changed = await invoke<boolean>("mirror_secondary_page_changed", { id: current.id }).catch(() => false);
        if (connection.current === current) setNativePageChanged(changed);
      }
      if (connection.current !== current) return;
      setSecondaryBackState(restored && secondaryInputRevision.current === revision ? "blocked" : "ready");
    } catch (reason) {
      if (connection.current !== current) return;
      setError(`恢复副屏应用失败：${String(reason)}`);
      setSecondaryBackState("blocked");
    } finally {
      current.backPending = false;
    }
  };
  const activateIme = () => {
    if (!connected) return;
    if (imeOpen) {
      imeInput.current?.focus();
      return;
    }
    setImeOpen(true);
    setTimeout(() => imeInput.current?.focus(), 0);
  };

  const effectActions = useRef<{ disconnect: typeof disconnect; cancelGesture: typeof cancelGesture; releasePointer: typeof releasePointer; setMirrorFullscreen: typeof setMirrorFullscreen; send: typeof send; refresh: typeof refresh; connectWifi: typeof connectWifi } | null>(null);
  const refresh = async (recover = false) => {
    const { devices } = useAndroidTabAudioStore.getState();
    if (refreshPending.current && !recover) return;
    refreshPending.current = true;
    const request = ++refreshRequest.current;
    if (recover || devices === null) setRefreshing(true);
    try {
      const list = await refreshAndroidDevices({ recover });
      if (!mounted.current || refreshRequest.current !== request || connection.current || wifiRequest.current) return;
      const connected = list.filter(device => device.status === "device" && device.serial !== rememberedWifi?.endpoint);
      const preferred = preferredMethodRef.current;
      const candidates = preferred ? connected.filter(device => getConnectionMethod(device.serial) === preferred) : connected;
      useAndroidTabAudioStore.setState(({ deviceSerial }) => ({ deviceSerial: deviceSerial || candidates[0]?.serial || "" }));
    } catch {
      // 查询失败由设备状态统一显示。
    } finally {
      if (refreshRequest.current === request) {
        refreshPending.current = false;
        if (mounted.current) setRefreshing(false);
      }
    }
  };

  const disconnect = (disposeWorker = false) => {
    cancelGesture();
    const current = connection.current;
    connection.current = null;
    wheelGeneration.current++;
    wheelDelta.current = 0;
    if (wheelStopTimer.current !== null) {
      window.clearTimeout(wheelStopTimer.current);
      wheelStopTimer.current = null;
    }
    window.clearTimeout(pointer.current?.holdTimer);
    pointer.current = null;
    setSwipeMode(false);
    imeComposingRef.current = false;
    imeCommittedRef.current = "";
    imeTextRef.current = "";
    if (mounted.current) { setImeOpen(false); setImeText(""); setSecondaryBackState("blocked"); setAtInitialPage(false); setNativePageChanged(false); }
    if (pendingMove.current !== null) cancelAnimationFrame(pendingMove.current);
    pendingMove.current = null; lastMove.current = null;
    if (current) {
      current.ended = true;
      current.initialPageTracker?.stop();
      clearInterval(current.statsTimer);
      if (current.decoder && current.decoder.state !== "closed") current.decoder.close();
      current.worker?.postMessage({ type: "stop", id: current.id });
      const audioClosed = current.audio?.close();
      console.info("[android-mirror] disconnect requested", { id: current.id, disposeWorker });
      // 先取消正在启动的会话，再等待启动返回并兜底停止，防止停止命令早于会话注册。
      const stopRequested = (async () => {
        await current.queue.catch(() => {});
        await invoke("mirror_stop", { id: current.id });
      })();
      current.stopRequested = stopRequested;
      stopping.current = (async () => {
        const results = await Promise.allSettled([audioClosed, stopRequested, current.startup]);
        await invoke("mirror_stop", { id: current.id });
        const failure = results.slice(0, 2).find(result => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        console.info("[android-mirror] disconnect complete", { id: current.id });
      })().catch(reason => {
        console.error("[android-mirror] disconnect failed", { id: current.id, error: String(reason) });
        if (mounted.current) setError(String(reason));
      }).finally(() => {
        current.unregisterAudio?.();
        stopping.current = null;
        if (!secondary) useAndroidTabAudioStore.setState(state => ({ mirrorSessionCount: state.mirrorSessionCount - 1 }));
        if (current.audioRoute && current.audioRoute.mode !== "suspended") void restoreMirrorAudio();
        if (mounted.current && !connection.current) {
          setSessionSerial(null);
          setStatus("idle");
          onSessionChange?.(false);
        }
      });
    }
    if (disposeWorker) {
      mirrorWorker.current?.terminate();
      mirrorWorker.current = null;
    }
    // 转移给 OffscreenCanvas 后，主线程不能再获取 2D 上下文。
    if (!canvasTransferred.current) {
      canvas.current?.getContext("2d")?.clearRect(0, 0, canvas.current.width, canvas.current.height);
    }
    frameRate.current = { frames: 0, started: performance.now() };
    if (mounted.current) { setFps(0); setStatus(stopping.current ? "stopping" : "idle"); setAudioStatus(""); setDimensions({ width: 0, height: 0 }); }
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 这是请求代次计数器，清理时需使最新请求失效。
      refreshRequest.current++;
      refreshPending.current = false;
      effectActions.current!.disconnect(true);
    };
  }, []);

  useLayoutEffect(() => {
    tabOpenRef.current = tabOpen;
    const current = connection.current;
    if (secondary || !sessionSerial || !current) return;
    const updateAudioApps = async (apps: string | undefined) => {
      const changed = current.secondaryAudioApps !== apps;
      current.secondaryAudioApps = apps;
      const route = current.audioRoute;
      if (!route) return;
      route.secondaryOnly = apps !== undefined;
      if (!changed && (apps === undefined || (route.mode !== "suspended"
        && (current.appliedSecondaryAudioApps === apps || current.secondaryAudioUpdatesUnavailable)))) return;
      await refreshMirrorAudioRoute(route);
    };
    if (tabOpen) {
      void updateAudioApps(undefined).catch(reason => console.warn("[android-mirror] could not restore device audio", reason));
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const checkSecondary = async () => {
      if (current.ended || connection.current !== current) return;
      try {
        const state = await invoke<{ active: boolean; apps: { user_id: number; package: string }[] }>(
          "mirror_secondary_audio_state", { serial: sessionSerial },
        );
        if (cancelled || current.ended || connection.current !== current) return;
        if (!state.active) {
          effectActions.current!.disconnect();
          return;
        }
        await updateAudioApps(JSON.stringify(state.apps));
      } catch (reason) {
        if (cancelled) return;
        console.warn("[android-mirror] could not check secondary sessions", String(reason));
      }
      if (!cancelled) timer = window.setTimeout(() => void checkSecondary(), 1000);
    };
    void checkSecondary();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tabOpen, secondary, sessionSerial]);

  useEffect(() => {
    if (secondary || !active) return;
    const update = () => document.hidden ? undefined : effectActions.current!.refresh();
    const unwatch = watchAndroidDevices(update);
    document.addEventListener("visibilitychange", update);
    return () => {
      unwatch();
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, secondary]);

  useEffect(() => {
    if (!secondary && active && status === "idle") void effectActions.current!.refresh();
  }, [active, secondary, status]);

  useEffect(() => {
    if (secondary || !sessionSerial || !discoveredDevices || deviceError) return;
    const current = connection.current;
    if (!current) return;
    const device = discoveredDevices.find(item => item.serial === sessionSerial);
    const replaced = current.transportId != null && device?.transport_id != null && current.transportId !== device.transport_id;
    if (device && !replaced && ["device", "offline", "version_unknown"].includes(device.status)) return;
    setError("设备连接已断开，请重新连接投屏。");
    setVideoStatus("disconnected");
    effectActions.current!.disconnect();
  }, [deviceError, discoveredDevices, secondary, sessionSerial]);

  useEffect(() => {
    if (!rememberedWifi) {
      attemptedWifiRestore.current = null;
    } else if (!secondary && active && status === "idle" && attemptedWifiRestore.current !== rememberedWifi.endpoint) {
      attemptedWifiRestore.current = rememberedWifi.endpoint;
      void effectActions.current!.connectWifi(rememberedWifi);
    }
  }, [active, rememberedWifi, secondary, status]);

  useEffect(() => {
    if (!active || status !== "connected" || connection.current?.worker) return;
    frameRate.current = { frames: 0, started: performance.now() };
    const timer = setInterval(() => {
      const now = performance.now();
      const { frames, started } = frameRate.current;
      setFps(visible.current && now > started ? Math.round(frames * 1000 / (now - started)) : 0);
      frameRate.current = { frames: 0, started: now };
    }, 1000);
    return () => clearInterval(timer);
  }, [active, status]);

  const setMirrorFullscreen = (entered: boolean) => {
    if (fullscreenRequested.current === entered) return;
    fullscreenRequested.current = entered;
    if (!entered) cancelGesture();
    if (mounted.current) {
      setFullscreen(entered);
      onFullscreenChange?.(entered);
    }
    // 不让 WebView2 进入 DOM 全屏，其自身的原生全屏
    // 生命周期在 Windows 上会与 Tauri 窗口状态冲突。
    fullscreenQueue.current = fullscreenQueue.current.then(async () => {
      const host = getCurrentWindow();
      if (entered) {
        previousWindow.current = {
          fullscreen: await host.isFullscreen(),
          maximized: await host.isMaximized(),
        };
        await host.setFullscreen(true);
      } else if (previousWindow.current) {
        const previous = previousWindow.current;
        await host.setFullscreen(previous.fullscreen);
        if (!previous.fullscreen && await host.isMaximized() !== previous.maximized) {
          if (previous.maximized) await host.maximize();
          else await host.unmaximize();
        }
        previousWindow.current = null;
      }
    }).catch(reason => { if (mounted.current) setError(`投屏全屏切换失败：${String(reason)}`); });
    if (entered) canvas.current?.focus();
  };
  useEffect(() => () => effectActions.current!.setMirrorFullscreen(false), []);
  useEffect(() => {
    const exit = (event: Event) => {
      if (!fullscreenRequested.current) return;
      effectActions.current!.setMirrorFullscreen(false);
      (event as ExitMirrorFullscreenEvent).detail.pending = fullscreenQueue.current;
    };
    window.addEventListener(EXIT_MIRROR_FULLSCREEN, exit);
    return () => window.removeEventListener(EXIT_MIRROR_FULLSCREEN, exit);
  }, []);
  const toggleFullscreen = () => setMirrorFullscreen(!fullscreenRequested.current);

  useEffect(() => {
    if (!secondary) return;
    let cancelled = false;
    void getCurrentWindow().isAlwaysOnTop().then(value => {
      if (!cancelled) setAlwaysOnTop(value);
    }).catch(reason => {
      if (!cancelled) setError(`读取窗口置顶状态失败：${String(reason)}`);
    });
    return () => { cancelled = true; };
  }, [secondary]);

  const toggleAlwaysOnTop = async () => {
    if (changingAlwaysOnTop) return;
    setChangingAlwaysOnTop(true);
    try {
      const nextValue = !alwaysOnTop;
      await getCurrentWindow().setAlwaysOnTop(nextValue);
      setAlwaysOnTop(nextValue);
    } catch (reason) {
      setError(`切换窗口置顶失败：${String(reason)}`);
    } finally {
      setChangingAlwaysOnTop(false);
    }
  };
  useEffect(() => {
    setFullscreenHint(fullscreen);
    if (!fullscreen) return;
    const timer = setTimeout(() => setFullscreenHint(false), 3000);
    return () => clearTimeout(timer);
  }, [fullscreen]);
  useEffect(() => {
    const cancel = () => effectActions.current!.cancelGesture();
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, []);
  useEffect(() => { effectActions.current!.cancelGesture(); }, [dimensions.width, dimensions.height]);
  useEffect(() => {
    const current = connection.current;
    if (!current || status !== "connected") return;
    const update = (enabled: boolean) => {
      // 串行处理，避免快速切换全屏时旧的常亮请求覆盖释放请求。
      displayWakeQueue.current = displayWakeQueue.current.then(() => {
        if (current.ended || connection.current !== current) return;
        return invoke<void>("mirror_keep_display_awake", { id: current.id, enabled });
      }).catch(reason => {
        console.warn("[android-mirror] display wake request failed", reason);
        if (enabled && mounted.current && connection.current === current) {
          setError(`电脑屏幕常亮设置失败：${String(reason)}`);
        }
      });
    };
    const visibilityChanged = () => update(fullscreen && active && !document.hidden);
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      update(false);
    };
  }, [fullscreen, active, status]);
  useEffect(() => {
    if (!active || status === "idle" || status === "stopping") effectActions.current!.setMirrorFullscreen(false);
  }, [active, status]);

  // 隐藏的标签页保留设备会话，但停止通过 IPC 传递视频。
  useEffect(() => {
    const update = () => {
      visible.current = active && !document.hidden;
      frameRate.current = { frames: 0, started: performance.now() };
      setFps(0);
      const current = connection.current;
      if (current) {
        current.waiting = true;
        current.transfer.visibleSince = performance.now();
        current.worker?.postMessage({ type: "visible", id: current.id, visible: visible.current });
        void invoke("mirror_visible", { id: current.id, visible: visible.current }).catch(() => {});
      }
      if (!visible.current && pointer.current !== null) effectActions.current!.releasePointer();
      if (!visible.current) effectActions.current!.cancelGesture();
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [active]);

  useEffect(() => {
    if (secondary || !tabOpen || status !== "connected") return;
    return subscribeDesktopClipboard(text => {
      if (!text || text.startsWith("nexusdesk:android-files:") || text === clipboardKnown.current) return;
      console.info("[android-mirror][clipboard] desktop-read", clipboardTextStats(text));
      const encoded = new TextEncoder().encode(text);
      if (encoded.length > (1 << 18) - 14) {
        console.warn("[android-mirror][clipboard] sync skipped: clipboard size limit");
        return;
      }
      clipboardKnown.current = text;
      const bytes = new Uint8Array(14 + encoded.length);
      bytes[0] = 9;
      const view = new DataView(bytes.buffer);
      view.setBigUint64(1, ++clipboardSequence.current);
      bytes[9] = 0;
      view.setUint32(10, encoded.length);
      bytes.set(encoded, 14);
      console.info("[android-mirror][clipboard] sync-send", { sequence: clipboardSequence.current.toString(), paste: false, ...clipboardTextStats(text) });
      void effectActions.current!.send(bytes);
    });
  }, [status, secondary, tabOpen]);

  useEffect(() => {
    if (!active || status !== "connected") {
      setKeyboardVisible(false);
      return;
    }
    const id = connection.current?.id;
    if (!id) return;
    let pending = false;
    let alive = true;
    let inputTimer: ReturnType<typeof setTimeout> | undefined;
    const syncKeyboardVisibility = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const current = connection.current;
        const revision = secondaryInputRevision.current;
        const inspectPage = secondary && !current?.backPending;
        const [shown, pageChanged] = await Promise.all([
          invoke<boolean>("mirror_keyboard_visible", { id }),
          inspectPage ? invoke<boolean>("mirror_secondary_page_changed", { id }).catch(() => false) : undefined,
        ]);
        if (alive && connection.current?.id === id) {
          setKeyboardVisible(previous => previous === shown ? previous : shown);
          if (pageChanged !== undefined && !current?.backPending && secondaryInputRevision.current === revision) {
            setNativePageChanged(pageChanged);
          }
        }
      } catch {
        if (alive) setKeyboardVisible(false);
      } finally {
        pending = false;
      }
    };
    checkKeyboardAfterInput.current = () => {
      clearTimeout(inputTimer);
      inputTimer = setTimeout(() => {
        void syncKeyboardVisibility();
        inputTimer = setTimeout(() => { void syncKeyboardVisibility(); }, 500);
      }, 250);
    };
    void syncKeyboardVisibility();
    const timer = setInterval(() => { void syncKeyboardVisibility(); }, 2500);
    document.addEventListener("visibilitychange", syncKeyboardVisibility);
    return () => {
      alive = false;
      checkKeyboardAfterInput.current = null;
      clearTimeout(inputTimer);
      document.removeEventListener("visibilitychange", syncKeyboardVisibility);
      clearInterval(timer);
    };
  }, [active, status, secondary]);

  const connect = async () => {
    const discovery = useAndroidTabAudioStore.getState();
    const currentDevice = discovery.devices?.find(device => device.serial === serial);
    if ((!secondary && (discovery.deviceDiscoveryError || discovery.deviceSerial !== serial || currentDevice?.status !== "device"))
      || wifiRequest.current || connection.current || stopping.current) {
      console.info("[android-mirror] connect ignored", { serialSelected: Boolean(serial), connectionActive: Boolean(connection.current), stopping: Boolean(stopping.current) });
      return;
    }
    const reportStartupError = (reason: string) => {
      setError(reason);
      if (secondary) void invoke("android_app_window_start_failed", { reason }).catch(console.error);
    };
    console.info("[android-mirror] connect requested", { serial, maxSize });
    if (!("VideoDecoder" in window)) {
      const reason = "当前 WebView 不支持 WebCodecs，请更新 WebView2 Runtime。";
      console.error("[android-mirror] connect unavailable", reason);
      reportStartupError(reason);
      return;
    }
    // 连接前已发出的设备查询可能在会话开始后才返回。
    refreshRequest.current++;
    refreshPending.current = false;
    setRefreshing(false);
    setError(""); setStatus("connecting"); setVideoStatus("waiting"); setVideoActivity(0);
    setPhoneAudioEnabled(false); setAudioSwitching(false);
    const id = crypto.randomUUID();
    const fail = (reason: unknown) => {
      const current = connection.current;
      if (current?.id !== id) return;
      console.error("[android-mirror] connect failed", { id, serial, error: String(reason) });
      disconnect();
      if (mounted.current) {
        if (current.transfer.ready) {
          setVideoStatus("disconnected");
          setError(String(reason));
        } else reportStartupError(String(reason));
      }
    };
    let decoder: VideoDecoder | undefined;
    let worker: Worker | undefined;
    const decoderMetrics = new MirrorVideoMetrics();
    const ipcMs = new TimingSamples();
    const videoHandlerMs = new TimingSamples();
    const audioHandlerMs = new TimingSamples();
    let receiveStats = emptyReceiveStats();
    let congestedAt: number | undefined;
    let initialPageTracker: Connection["initialPageTracker"];
    try {
      const targetCanvas = canvas.current;
      const canUseWorker = Boolean(mirrorWorker.current || (targetCanvas && typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && "transferControlToOffscreen" in targetCanvas));
      if (secondary && !canUseWorker) initialPageTracker = createMirrorInitialPageTracker(initial => {
        if (connection.current?.id === id) setAtInitialPage(initial);
      });
      if (canUseWorker) {
        worker = mirrorWorker.current ?? undefined;
        if (!worker) {
          const offscreen = targetCanvas!.transferControlToOffscreen();
          canvasTransferred.current = true;
          worker = new Worker(new URL("../../../workers/androidMirror.worker.js", import.meta.url), { type: "module" });
          worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
          mirrorWorker.current = worker;
        }
        worker.onmessage = event => {
          const current = connection.current;
          if (current?.id !== id || (event.data.id && event.data.id !== id)) return;
          if (event.data.type === "dimensions") setDimensions({ width: event.data.width, height: event.data.height });
          else if (event.data.type === "initial-page") setAtInitialPage(event.data.initial);
          else if (event.data.type === "stats" && event.data.id === id) {
            const { type: _type, endedAt, ...stats } = event.data;
            if (visible.current && stats.visible && stats.windowMs > 0) {
              setFps(Math.round(stats.drawn * 1000 / stats.windowMs));
              recordVideoActivity(current.transfer, stats.packets, stats.drawn);
            }
            console.info("[android-mirror] video worker", {
              ...stats, endedAtMs: Math.round(endedAt),
              statsDeliveryMs: Math.max(0, Math.round(performance.timeOrigin + performance.now() - endedAt)),
            });
          }
          else if (event.data.type === "error") fail(event.data.message);
        };
      } else decoder = new VideoDecoder({
        output: frame => {
          try {
            const target = canvas.current;
            if (!target || !visible.current || connection.current?.id !== id) return;
            decoderMetrics.output(frame.timestamp, performance.now());
            if (target.width !== frame.displayWidth || target.height !== frame.displayHeight) {
              target.width = frame.displayWidth; target.height = frame.displayHeight;
            }
            // 断开连接会清空显示尺寸，但保留画布尺寸。
            // 即使新会话使用相同分辨率，也需要恢复显示尺寸。
            const width = frame.displayWidth, height = frame.displayHeight;
            setDimensions(previous => previous.width === width && previous.height === height
              ? previous : { width, height });
            const context = target.getContext("2d");
            if (context) {
              const drawStarted = performance.now();
              context.drawImage(frame, 0, 0);
              decoderMetrics.drew(drawStarted, performance.now());
              frameRate.current.frames++;
              initialPageTracker?.drew(target);
            }
          } finally { frame.close(); }
        },
        error: fail,
      });
    } catch (reason) {
      console.error("[android-mirror] decoder initialization failed", { serial, error: String(reason) });
      setStatus("idle");
      reportStartupError(String(reason));
      if (!secondary) void refresh();
      return;
    }
    const transfer: MirrorTransfer = {
      ready: false, visibleSince: performance.now(), lastPacketAt: 0, lastFrameAt: 0,
      lastProbeAt: 0, probePending: false, probeFailures: 0, recoveryPendingAt: 0, recoveryFailures: 0,
      lastResponseAt: 0, refreshAt: 0,
    };
    const current: Connection = { audioGeneration: 0, id, serial, transportId: currentDevice?.transport_id, decoder, worker, initialPageTracker, config: new Uint8Array(), waiting: true, ended: false, queue: Promise.resolve(), statsTimer: 0, transfer };
    connection.current = current;
    setSessionSerial(serial);
    onSessionChange?.(true);
    setAtInitialPage(Boolean(secondary && (worker || initialPageTracker)));
    if (!secondary) useAndroidTabAudioStore.setState(state => ({ mirrorSessionCount: state.mirrorSessionCount + 1 }));
    worker?.postMessage({ type: "start", id, visible: visible.current, trackInitialPage: Boolean(secondary) });
    let statsStarted = performance.now();
    current.statsTimer = setInterval(() => {
      if (current.ended || connection.current !== current) return;
      const now = performance.now();
      const windowMs = Math.round(now - statsStarted);
      statsStarted = now;
      const decode = decoder && decoderMetrics.take();
      if (visible.current && decode) recordVideoActivity(transfer, receiveStats.packets - receiveStats.config, decode.drawn);
      if (visible.current && transfer.ready) {
        const frameAge = now - Math.max(transfer.lastFrameAt, transfer.visibleSince);
        if (transfer.recoveryPendingAt && now - transfer.recoveryPendingAt >= mirrorRefreshTimeoutMs) {
          transfer.recoveryFailures++;
          transfer.recoveryPendingAt = 0;
        }
        if (frameAge >= mirrorIdleMs && !transfer.recoveryPendingAt && !transfer.probePending
          && now - transfer.lastProbeAt >= mirrorProbeIntervalMs) {
          transfer.lastProbeAt = now;
          transfer.probePending = true;
          transfer.recoveryPendingAt = now;
          void invoke("mirror_probe", { id }).then(() => {
            transfer.lastResponseAt = performance.now();
            transfer.probeFailures = 0;
            if (connection.current === current && visible.current) setVideoActivity(transfer.lastResponseAt);
          }).catch(() => {
            transfer.probeFailures++;
            transfer.recoveryPendingAt = 0;
          }).finally(() => { transfer.probePending = false; });
        }
        if ((transfer.probeFailures >= 3 || transfer.recoveryFailures >= 3) && frameAge >= mirrorIdleMs) {
          fail("投屏控制或画面恢复无响应，请检查 USB 或 Wi-Fi 后重新连接投屏。");
          return;
        }
        else if (transfer.refreshAt) {
          setVideoStatus(now - transfer.refreshAt < mirrorRefreshTimeoutMs ? "refreshing" : "stalled");
        } else if (frameAge < mirrorIdleMs && transfer.lastFrameAt >= transfer.visibleSince) {
          setVideoStatus("streaming");
        } else if (frameAge >= mirrorIdleMs && (!transfer.lastFrameAt || now - transfer.lastPacketAt < mirrorIdleMs)) {
          setVideoStatus("stalled");
        } else setVideoStatus(now - transfer.lastResponseAt < mirrorRefreshTimeoutMs && transfer.lastResponseAt > 0 ? "idle" : "waiting");
      }
      console.info("[android-mirror] video page", {
        id, endedAtMs: Date.now(), windowMs, timerLagMs: Math.max(0, windowMs - 1000),
        path: worker ? "worker" : "main", visible: visible.current, ...receiveStats,
        rustToPageMs: ipcMs.take(), videoHandlerMs: videoHandlerMs.take(), audioHandlerMs: audioHandlerMs.take(),
        ...(decoder && { decoderQueue: decoder.decodeQueueSize, decode }),
      });
      receiveStats = emptyReceiveStats();
    }, 1000);
    const audioFailed = (reason: string) => {
      if (current.ended || connection.current !== current) return;
      console.warn("[android-mirror] audio failed", { id, serial, reason });
      void current.audio?.close().catch(() => {});
      current.audio = undefined;
      if (mounted.current) setAudioStatus(reason);
    };
    // 在点击连接时恢复音频上下文，以允许音频播放。
    let audioReady: Promise<void> = Promise.resolve();
    if (!secondary) {
      try {
        current.audio = new MirrorAudio(id);
        audioReady = current.audio.resume().catch(reason => {
          console.warn("[android-mirror] audio resume failed", { id, serial, error: String(reason) });
          audioFailed("电脑音频播放失败，请检查声音设置后重新连接");
        });
      } catch (reason) {
        console.warn("[android-mirror] audio initialization failed", { id, serial, error: String(reason) });
        audioFailed("当前环境无法播放音频");
      }
    }
    const setAudioMode = async (mode: MirrorAudioMode) => {
      if (current.ended) {
        await current.stopRequested;
        return;
      }
      const apps = current.secondaryAudioApps;
      const appliedApps = current.appliedSecondaryAudioApps;
      if (connection.current !== current || (route.mode === mode && appliedApps === apps)) return;
      const phoneAudio = mode === "phone" && apps === undefined;
      const wasPhoneAudio = route.mode === "phone" && appliedApps === undefined;
      if (mode !== "suspended" && route.mode !== "suspended" && !phoneAudio && !wasPhoneAudio) {
        const generation = current.audioGeneration;
        const updated = !current.secondaryAudioUpdatesUnavailable
          && await invoke<boolean>("mirror_audio_update_apps", { id, secondaryOnly: apps !== undefined });
        if (current.ended || connection.current !== current || generation !== current.audioGeneration) return;
        if (updated) {
          current.audio?.reset();
          route.mode = mode;
          current.appliedSecondaryAudioApps = apps;
          setPhoneAudioEnabled(false);
          return;
        }
        if (apps !== undefined) {
          current.secondaryAudioUpdatesUnavailable = true;
          throw new Error("当前音频路由无法在保持手机静音时切换为副屏隔离，已保留原音频输出。");
        }
      }
      const generation = ++current.audioGeneration;
      current.audio?.reset();
      if (mode === "suspended") {
        await invoke("mirror_audio_stop", { id });
        route.mode = mode;
        if (connection.current === current) {
          setPhoneAudioEnabled(false);
          setAudioStatus("投屏音频已暂停");
        }
        return;
      }
      route.mode = "suspended";
      current.secondaryAudioUpdatesUnavailable = false;
      setPhoneAudioEnabled(false);
      setAudioStatus("等待手机音频");
      try {
        if (!current.audio) {
          current.audio = new MirrorAudio(id);
          await current.audio.resume();
        }
        if (current.ended || connection.current !== current) return;
        const audioChannel = new Channel<ArrayBuffer>();
        audioChannel.onmessage = buffer => {
          if (current.ended || connection.current !== current || generation !== current.audioGeneration) return;
          if (!buffer.byteLength) {
            current.audioGeneration++;
            route.mode = "suspended";
            setPhoneAudioEnabled(false);
            audioFailed("音频不可用。请检查应用是否允许录音，然后重新连接。");
            return;
          }
          if (!current.audio) return;
          const started = performance.now();
          receiveStats.audioPackets++;
          try {
            current.audio.play(buffer);
            setAudioStatus("声音由电脑播放");
          } catch (reason) { audioFailed(String(reason)); }
          finally { audioHandlerMs.add(performance.now() - started); }
        };
        await invoke("mirror_audio_start", { id, phoneAudio, secondaryOnly: apps !== undefined, channel: audioChannel });
        if (current.ended || connection.current !== current || generation !== current.audioGeneration) return;
        route.mode = mode;
        current.appliedSecondaryAudioApps = apps;
        setPhoneAudioEnabled(phoneAudio);
      } catch (reason) {
        audioFailed(String(reason));
        throw reason;
      }
    };
    const deviceKey = devices.find(device => device.serial === serial)?.physical_serial ?? serial;
    const route: MirrorAudioRoute = { deviceKey, mode: "suspended", setMode: setAudioMode };
    const clipboardChannel = new Channel<string>();
    clipboardChannel.onmessage = text => {
      if (current.ended || connection.current !== current || !tabOpenRef.current || !text) return;
      console.info("[android-mirror][clipboard] android-received", clipboardTextStats(text));
      clipboardKnown.current = text;
      void invoke("write_text_clipboard", { text }).catch(reason => {
        if (mounted.current && connection.current === current) setError(`同步手机剪贴板失败：${String(reason)}`);
      });
    };
    const videoEndpoint = worker ? new Channel<string>() : undefined;
    if (videoEndpoint) {
      videoEndpoint.onmessage = url => {
        if (!current.ended && connection.current === current) worker?.postMessage({ type: "socket", id, url });
      };
    }
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = buffer => {
      if (current.ended || connection.current !== current) return;
      const receivedAt = performance.now();
      const receivedAtMs = Date.now();
      try {
        if (!buffer.byteLength) { fail("设备连接已断开，请重新连接投屏。"); return; }
        const { config, key, data, timestamp, sentAtMs, packetSize } = readMirrorVideoPacket(buffer);
        if (sentAtMs > 0) ipcMs.add(receivedAtMs - sentAtMs);
        receiveStats.packets++;
        receiveStats.bytes += packetSize;
        if (worker) {
          if (config) receiveStats.config++;
          else if (key) receiveStats.key++;
          else receiveStats.delta++;
          const forwardedAt = performance.timeOrigin + performance.now();
          worker.postMessage({ type: "packet", id, forwardedAt, data: buffer }, [buffer]);
          receiveStats.forwarded++;
          return;
        }
        if (config) {
          receiveStats.config++;
          current.config = data.slice();
          const codec = codecFromConfig(data);
          if (!codec) throw new Error("无法读取 H.264 编码参数");
          decoderMetrics.clearPending();
          decoder?.configure({ codec, optimizeForLatency: true });
          congestedAt = undefined;
          current.waiting = true;
          return;
        }
        if (!visible.current || decoder?.state !== "configured") { current.waiting = true; return; }
        const queued = decoder.decodeQueueSize;
        decoderMetrics.queue(queued);
        congestedAt = queued > 3 ? congestedAt ?? receivedAt : undefined;
        const stale = sentAtMs > 0 && receivedAtMs - sentAtMs > 120;
        if (!current.waiting && (stale || queued >= 8 || (congestedAt !== undefined && receivedAt - congestedAt >= 80))) {
          decoderMetrics.resetForOverload(receivedAt);
          decoder.reset();
          const codec = codecFromConfig(current.config);
          if (codec) decoder.configure({ codec, optimizeForLatency: true });
          current.waiting = true;
          congestedAt = undefined;
        }
        if (stale) {
          receiveStats.waitingDrop++;
          decoderMetrics.waitingDrop();
          return;
        }
        if (current.waiting && !key) {
          receiveStats.waitingDrop++;
          decoderMetrics.waitingDrop();
          return;
        }
        if (key) receiveStats.key++; else receiveStats.delta++;
        const payload = key ? new Uint8Array(current.config.length + data.length) : data;
        if (key) { payload.set(current.config); payload.set(data, current.config.length); }
        const chunk = new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: payload });
        decoderMetrics.submit(timestamp, performance.now());
        decoder.decode(chunk);
        decoderMetrics.queue(decoder.decodeQueueSize);
        current.waiting = false;
      } catch (reason) { fail(reason); }
      finally { videoHandlerMs.add(performance.now() - receivedAt); }
    };
    try {
      console.info("[android-mirror] waiting for audio initialization", { id, serial });
      await audioReady;
      if (current.ended || connection.current !== current) return;
      console.info("[android-mirror] invoking mirror_start", { id, serial, maxSize });
      current.startup = invoke("mirror_start", { id, serial, maxSize, channel, clipboardChannel, videoEndpoint });
      await current.startup;
      if (!secondary && !current.ended && connection.current === current) {
        route.secondaryOnly = current.secondaryAudioApps !== undefined;
        current.audioRoute = route;
        current.unregisterAudio = registerMirrorAudio(route);
        setAudioStatus("等待手机音频");
        if (route.secondaryOnly) {
          await refreshMirrorAudioRoute(route).catch(reason => {
            console.warn("[android-mirror] could not isolate secondary audio", reason);
          });
        }
        else await restoreMirrorAudio();
      }
      // adb 仍在启动时，标签页可能已关闭或断开连接。
      if (current.ended || connection.current !== current) return;
      await invoke("mirror_visible", { id, visible: visible.current });
      if (connection.current === current && mounted.current) {
        // 后端在发送熄屏命令前记录恢复责任。
        if (!secondary) await send(new Uint8Array([10, 0]));
        if (current.ended || connection.current !== current) return;
        console.info("[android-mirror] connect established", { id, serial });
        setSwipeMode(true);
        transfer.visibleSince = performance.now();
        transfer.ready = true;
        setStatus("connected");
      }
    } catch (reason) { fail(reason); }
  };

  const recordVideoActivity = (transfer: MirrorTransfer, packets: number, drawn: number) => {
    const now = performance.now();
    if (packets) {
      transfer.lastPacketAt = now;
      transfer.probeFailures = 0;
      transfer.recoveryFailures = 0;
      transfer.recoveryPendingAt = 0;
      setVideoActivity(now);
    }
    if (drawn) {
      transfer.lastFrameAt = now;
      transfer.refreshAt = 0;
    }
  };

  const connectRef = useRef(connect);
  connectRef.current = connect;
  useEffect(() => {
    if (secondary) void connectRef.current();
  }, [secondary]);

  const selectDevice = (deviceSerial: string, next?: ConnectionMethod) => {
    if (next) {
      preferredMethodRef.current = next;
      setPreferredMethod(next);
    }
    useAndroidTabAudioStore.setState({ deviceSerial });
  };

  const selectConnectionMethod = (next: ConnectionMethod) => {
    const current = devices.find(device => device.serial === serial);
    const candidates = devices.filter(device => device.status === "device" && getConnectionMethod(device.serial) === next);
    const selected = candidates.find(device => device.serial === serial)
      ?? candidates.find(device => current?.physical_serial && device.physical_serial === current.physical_serial)
      ?? candidates[0];
    selectDevice(selected?.serial ?? "", next);
  };

  const waitForWifi = async (endpoint: string, physicalSerial?: string | null) => {
    for (const delay of [0, 250, 500, 1000, 1000]) {
      if (delay) await new Promise(resolve => window.setTimeout(resolve, delay));
      if (!mounted.current) return;
      const list = await refreshAndroidDevices().catch(() => undefined);
      const device = list?.find(item => item.serial === endpoint && item.status === "device");
      if (!device || (physicalSerial && !device.physical_serial)) continue;
      if (physicalSerial && device.physical_serial !== physicalSerial) throw new Error("Wi-Fi 地址对应的手机已变更。");
      return device;
    }
    throw new Error("Wi-Fi 设备尚未就绪，请检查手机和电脑的局域网连接后重试。");
  };

  const connectWifi = async (remembered?: RememberedWifiDevice, selectRestored = false) => {
    if (wifiRequest.current || connection.current || stopping.current || (!remembered && !deviceReady)) return;
    wifiRequest.current = true;
    setWifiBusy(true); setError("");
    let ready = false;
    try {
      if (remembered) await invoke("mirror_restore_wifi", remembered);
      const endpoint = remembered?.endpoint ?? await invoke<string>("mirror_connect_wifi", { serial });
      const device = await waitForWifi(endpoint, remembered?.physicalSerial ?? selectedDevice?.physical_serial);
      if (!mounted.current || !device) return;
      ready = true;
      const selected = useAndroidTabAudioStore.getState().deviceSerial;
      if (!remembered || selectRestored || !selected || selected === endpoint) selectDevice(endpoint, "wifi");
    } catch (reason) {
      if (mounted.current) setError(remembered ? `无法恢复已记住的 Wi-Fi 手机：${String(reason)}` : String(reason));
    } finally {
      wifiRequest.current = false;
      if (mounted.current) {
        setWifiBusy(false);
        if (!ready) void refresh();
      }
    }
  };
  const rememberSelectedWifi = () => {
    const wifi = normalizeRememberedWifiDevice({ endpoint: serial, physicalSerial: selectedDevice?.physical_serial });
    if (!wifi || !deviceReady) return;
    attemptedWifiRestore.current = wifi.endpoint;
    setRememberedWifi(wifi);
  };

  const noteSecondaryInput = (current: Connection) => {
    if (!secondary) return;
    if (!nativePageChanged && !keyboardVisible) {
      current.initialPageTracker?.beforeInput();
      current.worker?.postMessage({ type: "before-input", id: current.id });
    }
    secondaryInputRevision.current++;
    setSecondaryBackState(state => state === "blocked" ? "ready" : state);
  };

  const send = (bytes: Uint8Array) => {
    const current = connection.current;
    if (!current || current.ended) return Promise.resolve();
    const message = bytes.slice();
    const diagnostic = bytes[0] === 2 ? pointerDiagnostics.current : null;
    const action = bytes[1];
    const queuedAt = performance.now();
    const actionTiming: { queuedAt: number; startedAt?: number; completedAt?: number } | null = diagnostic && (action === 0 || action === 1)
      ? { queuedAt }
      : null;
    if (diagnostic && action === 2) diagnostic.queuedMoves++;
    if (diagnostic && actionTiming) {
      if (action === 0) diagnostic.down = actionTiming;
      else diagnostic.up = actionTiming;
    }
    const textInput = bytes[0] === 1 || (bytes[0] === 9 && bytes[9] === 1);
    const keyOrTouch = bytes[0] === 0 || bytes[0] === 2;
    if (textInput || (keyOrTouch && bytes[1] === 1)) {
      checkKeyboardAfterInput.current?.();
    }
    if (textInput || (keyOrTouch && bytes[1] === 0 && (bytes[0] !== 0 || new DataView(bytes.buffer).getUint32(2) !== 4))) noteSecondaryInput(current);
    // 串行发送控制消息，确保释放操作不会先于按下操作到达。
    current.queue = current.queue.then(async () => {
      if (diagnostic && action === 2) {
        diagnostic.queueWaitMs += performance.now() - queuedAt;
      }
      if (current.ended) return;
      if (actionTiming) actionTiming.startedAt = performance.now();
      await invoke("mirror_control", { id: current.id, data: Array.from(message) });
      if (actionTiming) actionTiming.completedAt = performance.now();
    }).catch(reason => {
      if (mounted.current && connection.current === current) {
        setError(String(reason));
        if (current.transfer.ready) setVideoStatus("disconnected");
        disconnect();
      }
    });
    return current.queue;
  };
  const refreshVideo = () => {
    const current = connection.current;
    if (!current || current.ended || videoStatus === "refreshing") return;
    setVideoStatus("refreshing");
    current.transfer.refreshAt = performance.now();
    current.queue = current.queue.then(async () => {
      if (current.ended) return;
      current.transfer.refreshAt = performance.now();
      // scrcpy 的重置请求只重启当前会话的视频采集和编码。
      await invoke("mirror_control", { id: current.id, data: [17] });
    }).catch(reason => {
      if (mounted.current && connection.current === current) {
        current.transfer.refreshAt = performance.now() - mirrorRefreshTimeoutMs;
        setVideoStatus("stalled");
        setError(`重新获取画面失败：${String(reason)}`);
      }
    });
  };
  const toggleScreenPower = () => {
    const current = connection.current;
    if (!current || current.ended || screenPowerPending) return;
    setScreenPowerPending(true);
    setError("");
    current.queue = current.queue.then(async () => {
      if (!current.ended) await invoke("mirror_toggle_screen_power", { id: current.id });
    }).catch(reason => {
      if (mounted.current && connection.current === current) setError(`切换手机屏幕电源失败：${String(reason)}`);
    }).finally(() => {
      if (mounted.current) setScreenPowerPending(false);
    });
  };
  const key = (code: number, metaState = 0) => {
    for (const action of [0, 1]) {
      const bytes = new Uint8Array(14); bytes[1] = action;
      const view = new DataView(bytes.buffer);
      view.setUint32(2, code);
      view.setUint32(10, metaState);
      send(bytes);
    }
  };
  const touch = (event: PointerEvent<HTMLCanvasElement>, action: number) => {
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    const bytes = touchMessage((event.clientX - rect.left) * target.width / rect.width,
      (event.clientY - rect.top) * target.height / rect.height, target.width, target.height, action);
    lastTouch.current = bytes;
    return bytes;
  };
  const lastTouch = useRef<Uint8Array | null>(null);
  const releasePointer = () => {
    if (pointer.current === null) return;
    window.clearTimeout(pointer.current.holdTimer);
    if (pendingMove.current !== null) cancelAnimationFrame(pendingMove.current);
    pendingMove.current = null; lastMove.current = null;
    if (lastTouch.current) {
      const bytes = lastTouch.current.slice(); bytes[1] = 1;
      const view = new DataView(bytes.buffer); view.setUint16(22, 0); view.setUint32(28, 0); send(bytes);
    }
    const diagnostic = pointerDiagnostics.current;
    if (diagnostic && localStorage.getItem(pointerDiagnosticsKey) === "true") {
      const durationMs = Math.round(performance.now() - diagnostic.startedAt);
      const current = connection.current;
      void (current?.queue ?? Promise.resolve()).finally(() => {
        console.info("[android-mirror][pointer] gesture", {
          durationMs,
          moveEvents: diagnostic.moves,
          queuedMoves: diagnostic.queuedMoves,
          maxDistanceCssPx: Math.round(diagnostic.maxDistance * 10) / 10,
          averageQueueWaitMs: diagnostic.queuedMoves ? Math.round(diagnostic.queueWaitMs / diagnostic.queuedMoves * 10) / 10 : 0,
          downQueueWaitMs: diagnostic.down?.startedAt === undefined ? null : Math.round(diagnostic.down.startedAt - diagnostic.down.queuedAt),
          downInvokeMs: diagnostic.down?.completedAt === undefined || diagnostic.down.startedAt === undefined
            ? null : Math.round(diagnostic.down.completedAt - diagnostic.down.startedAt),
          upQueueWaitMs: diagnostic.up?.startedAt === undefined ? null : Math.round(diagnostic.up.startedAt - diagnostic.up.queuedAt),
          upInvokeMs: diagnostic.up?.completedAt === undefined || diagnostic.up.startedAt === undefined
            ? null : Math.round(diagnostic.up.completedAt - diagnostic.up.startedAt),
          cancelReason: diagnostic.cancelReason ?? null,
        });
      });
    }
    pointerDiagnostics.current = null;
    pointer.current = null;
  };
  const connected = status === "connected";
  const cancelGesture = () => {
    const current = gesture.current;
    if (!current || current.cancelled) return;
    current.cancelled = true;
    void invoke("mirror_cancel_gesture", { id: current.connection.id, gestureId: current.id }).catch(() => {});
  };
  const startGesture = async (action: GestureAction, placement: SwipePlacement) => {
    const session = connection.current;
    const target = canvas.current;
    if (!session || session.ended || !target || !dimensions.width || !dimensions.height
      || pointer.current !== null || !visible.current) return;
    const running = gesture.current;
    if (running?.connection === session) {
      if (running.cancelled) return;
      if (action === "tap" && running.action === "tap") running.pendingTaps++;
      else if (action !== "tap") running.pendingSwipe = { action, placement };
      return;
    }
    const { width, height } = target;
    const current: Gesture = { id: ++nextGestureId.current, connection: session, action, cancelled: false, pendingTaps: 0 };
    gesture.current = current;
    try {
      await session.queue;
      while (!current.cancelled && connection.current === session && !session.ended && visible.current
        && target.width === width && target.height === height) {
        noteSecondaryInput(session);
        const outcome = await invoke<GestureRunOutcome>("mirror_run_gesture", {
          id: session.id, gestureId: current.id, gesture: action, width, height, ...placement,
        });
        if (outcome !== "completed" || current.cancelled || connection.current !== session || session.ended) break;
        checkKeyboardAfterInput.current?.();
        if (!current.pendingTaps) break;
        current.pendingTaps--;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
    } catch (reason) {
      if (mounted.current && connection.current === session && !session.ended) {
        setError(String(reason));
        setVideoStatus("disconnected");
        disconnect();
      }
    } finally {
      if (gesture.current === current) {
        gesture.current = null;
        if (!current.cancelled && current.pendingSwipe && connection.current === session && !session.ended) {
          void startGesture(current.pendingSwipe.action, current.pendingSwipe.placement);
        }
      }
    }
  };
  const startPointerGesture = (action: GestureAction) =>
    startGesture(action, { center: action === "tap" ? undefined : pointerSwipeCenter(canvas.current, mousePosition.current) });
  const handleGestureShortcut = (event: KeyboardEvent | React.KeyboardEvent) => {
    const shortcut = gestureShortcuts.get(event.key);
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (!shortcut || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || nativeEvent.isComposing || nativeEvent.keyCode === 229 || imeComposingRef.current
      || imeTextRef.current || imeText || imeInput.current?.value) return;
    event.preventDefault();
    event.stopPropagation();
    if (keyboardVisible) key(shortcut.androidKeyCode);
    else if (!event.repeat) void startPointerGesture(shortcut.action);
  };
  const clearImeInput = (input: HTMLInputElement) => {
    input.value = "";
    imeTextRef.current = "";
    setImeText("");
  };
  const insertImeText = (text: string) => {
    setImeOpen(true);
    setTimeout(() => {
      const input = imeInput.current;
      if (!input) { sendText(text); return; }
      input.focus();
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.setRangeText(text, start, end, "end");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }, 0);
  };
  const sendAndroidBackRef = useRef(sendAndroidBack);
  const setMirrorFullscreenRef = useRef(setMirrorFullscreen);
  const startPointerGestureRef = useRef(startPointerGesture);
  const handleGestureShortcutRef = useRef(handleGestureShortcut);
  const wheelGestureQueue = useRef(Promise.resolve());
  const wheelDelta = useRef(0);
  const wheelGeneration = useRef(0);
  const wheelStopTimer = useRef<number | null>(null);
  sendAndroidBackRef.current = sendAndroidBack;
  setMirrorFullscreenRef.current = setMirrorFullscreen;
  startPointerGestureRef.current = startPointerGesture;
  handleGestureShortcutRef.current = handleGestureShortcut;
  useEffect(() => {
    const stage = mirrorStage.current;
    const element = canvas.current;
    if (!connected || !stage || !element) return;
    const handleWheel = (event: WheelEvent) => {
      if (!visible.current || event.ctrlKey || event.metaKey) return;
      if (event.target !== stage && event.target !== element) return;
      event.preventDefault();
      mousePosition.current = { clientX: event.clientX, clientY: event.clientY };
      const session = connection.current;
      if (!session || session.ended) return;
      if (wheelStopTimer.current !== null) window.clearTimeout(wheelStopTimer.current);
      const generation = wheelGeneration.current;
      wheelStopTimer.current = window.setTimeout(() => {
        wheelGeneration.current++;
        wheelDelta.current = 0;
        wheelStopTimer.current = null;
      }, 120);
      const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
      wheelDelta.current += event.deltaY * scale;
      const action = wheelDelta.current < 0 ? "down" : "up";
      const count = Math.floor(Math.abs(wheelDelta.current) / 80);
      if (!count) return;
      wheelDelta.current %= 80;
      wheelGestureQueue.current = wheelGestureQueue.current.then(async () => {
        for (let index = 0; index < count; index++) {
          while (gesture.current?.connection === session) {
            await new Promise(resolve => setTimeout(resolve, 16));
          }
          if (wheelGeneration.current !== generation || !visible.current
            || connection.current !== session || session.ended) return;
          await startPointerGestureRef.current(action);
        }
      }).catch(reason => {
        console.warn("[android-mirror] wheel gesture failed", reason);
      });
    };
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [connected]);
  useEffect(() => () => {
    if (wheelStopTimer.current !== null) window.clearTimeout(wheelStopTimer.current);
  }, []);
  useEffect(() => {
    if (!active) return;
    const updateMousePosition = (event: globalThis.PointerEvent) => {
      if (event.pointerType === "mouse") {
        mousePosition.current = { clientX: event.clientX, clientY: event.clientY };
      }
    };
    const clearMousePosition = () => { mousePosition.current = null; };
    const onPointerOut = (event: globalThis.PointerEvent) => {
      if (event.pointerType === "mouse" && !event.relatedTarget) clearMousePosition();
    };
    window.addEventListener("pointermove", updateMousePosition, true);
    window.addEventListener("pointerdown", updateMousePosition, true);
    window.addEventListener("pointerup", updateMousePosition, true);
    window.addEventListener("pointerout", onPointerOut, true);
    window.addEventListener("blur", clearMousePosition);
    return () => {
      window.removeEventListener("pointermove", updateMousePosition, true);
      window.removeEventListener("pointerdown", updateMousePosition, true);
      window.removeEventListener("pointerup", updateMousePosition, true);
      window.removeEventListener("pointerout", onPointerOut, true);
      window.removeEventListener("blur", clearMousePosition);
      clearMousePosition();
    };
  }, [active]);
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !active || !connected || document.hidden || !document.hasFocus()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(gestureShortcutExcludedTargets)) return;
      if (event.key === "Escape" && fullscreenRequested.current
        && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        setMirrorFullscreenRef.current(false);
        return;
      }
      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
        && !imeComposingRef.current && !event.isComposing && event.keyCode !== 229) {
        // 应用窗口全屏时由全局全屏处理器接管 Esc，避免被发送为手机返回键。
        if (document.querySelector('[data-editor-fullscreen]')) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) sendAndroidBackRef.current();
        return;
      }
      handleGestureShortcutRef.current(event);
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [active, connected]);
  effectActions.current = { disconnect, cancelGesture, releasePointer, setMirrorFullscreen, send, refresh, connectWifi };
  const wifiButtonLabel = wifiBusy ? "正在切换…" : "切换到 Wi-Fi";
  const connectionButtonLabel = status === "stopping" ? "正在断开…"
    : status === "connecting" ? "取消连接" : connected ? "断开" : "连接";
  const ConnectionIcon = status === "stopping" ? RefreshCw
    : status === "connecting" ? X : connected ? Plug : Unplug;
  const content = <div ref={panel} data-mirror-fullscreen={fullscreen ? "true" : undefined}
    className={`android-connection-panel ${fullscreen ? "fixed android-mirror-fullscreen no-drag-region bg-ide-video-bg" : "absolute bg-ide-bg"} inset-0 flex flex-col ${active ? "" : "hidden"}`}
    style={fullscreen ? { inset: 0 } : undefined}
    onKeyDownCapture={e => {
      if (e.defaultPrevented) return;
      if (active && connected && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
        && e.key.toLowerCase() === "a" && (e.target === canvas.current || e.target === imeInput.current)
        && !imeComposingRef.current && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
        e.preventDefault(); e.stopPropagation();
        // 将 Ctrl+A 发送给手机当前输入框，避免只选中电脑端的输入代理。
        key(29, 0x1000);
        return;
      }
      if (secondary && connected && e.key === "F11" && !e.repeat
        && !imeComposingRef.current && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
        e.preventDefault(); e.stopPropagation(); toggleFullscreen();
        return;
      }
      if (e.key === "Escape" && fullscreenRequested.current
        && !imeComposingRef.current && !e.nativeEvent?.isComposing && e.nativeEvent?.keyCode !== 229) {
        e.preventDefault(); e.stopPropagation(); setMirrorFullscreen(false);
        return;
      }
      if (e.key === "Escape" && active && connected
        && (e.target === canvas.current || e.target === imeInput.current)
        && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
        && !imeComposingRef.current && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
        e.preventDefault(); e.stopPropagation();
        if (!e.repeat) sendAndroidBack();
        return;
      }
      if (!active || !connected || document.hidden || !document.hasFocus()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target !== canvas.current && target !== imeInput.current
        && target?.closest(gestureShortcutExcludedTargets)) return;
      handleGestureShortcut(e);
    }}>
    <div className="workspace-toolbar android-connection-toolbar flex border-b border-ide-panel-border pr-2" style={{ display: fullscreen ? "none" : undefined }} role="toolbar" aria-label="安卓连接控制">
      <div className="workspace-toolbar-scroll markdown-toolbar workspace-toolbar-start min-w-0 flex-1 items-center !border-0">
        {!secondary && <>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger data-allow-keyboard-focus aria-label={`连接方式：${methodLabel}`} title={`连接方式：${methodLabel}`} disabled={status !== "idle" || wifiBusy}>
              <MethodIcon size={14} aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="ide-menu" align="start" aria-label="连接方式">
                {(["usb", "wifi"] as const).map(value =>
                  <DropdownMenu.Item key={value} checked={value === method} onSelect={() => selectConnectionMethod(value)}>
                    {`${connectionMethods[value].label} 连接`}
                  </DropdownMenu.Item>)}
                {deviceReady && serial.endsWith(":5555") && selectedDevice?.physical_serial && rememberedWifi?.endpoint !== serial &&
                  <DropdownMenu.Item onSelect={rememberSelectedWifi}>记住此 Wi-Fi 手机</DropdownMenu.Item>}
                {rememberedWifi && !devices.some(device => device.serial === rememberedWifi.endpoint && device.status === "device"
                  && device.physical_serial === rememberedWifi.physicalSerial) &&
                  <DropdownMenu.Item onSelect={() => void connectWifi(rememberedWifi, true)}>重新连接已记住的 Wi-Fi 手机</DropdownMenu.Item>}
                {rememberedWifi && <DropdownMenu.Item onSelect={() => setRememberedWifi(null)}>忘记已保存的 Wi-Fi 手机</DropdownMenu.Item>}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
          <select aria-label="Android 设备" className="min-w-0 max-w-48 rounded-sm bg-ide-bg p-1 text-ui-sm/4" value={serial} disabled={status !== "idle" || wifiBusy || Boolean(deviceError)} onChange={e => {
            const deviceSerial = e.target.value;
            selectDevice(deviceSerial, deviceSerial ? getConnectionMethod(deviceSerial) : undefined);
          }}>
            <option value="">{refreshing ? (discoveredDevices === null ? "正在连接 ADB…" : "正在查找设备…") : !deviceError && discoveredDevices && !methodDevices.length ? `未发现 ${methodLabel} 设备` : "选择设备"}</option>
            {devices.map(device => <option key={device.serial} value={device.serial} disabled={device.status !== "device"}>
              {`${connectionMethods[getConnectionMethod(device.serial)].label} · ${device.model} · ${device.serial}`}{device.status === "unauthorized" ? "（请在手机授权）" : device.status === "unsupported" ? "（需要 Android 13 或更高版本）" : device.status === "version_unknown" ? "（无法读取 Android 版本，请刷新设备）" : device.status !== "device" ? `（${device.status}）` : ""}
            </option>)}
          </select>
          {serial && method === "usb" && <button type="button" aria-label={wifiButtonLabel} title={wifiButtonLabel}
            disabled={status !== "idle" || wifiBusy || !deviceReady} onClick={() => connectWifi()}>
            {wifiBusy ? <RefreshCw size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <Wifi size={14} aria-hidden="true" />}
          </button>}
          <select aria-label="投屏最长边像素" title="最长边像素，断开后可调整" className="rounded-sm bg-ide-bg p-1 text-ui-sm/4" value={maxSize} disabled={status !== "idle"} onChange={e => setMaxSize(Number(e.target.value))}>
            {[720, 1080, 1440].map(size => <option key={size} value={size}>{size}px</option>)}
          </select>
          <button type="button" aria-label={connectionButtonLabel} title={connectionButtonLabel}
            disabled={status === "stopping" || (status === "idle" && (!deviceReady || wifiBusy))} onClick={() => status === "idle" ? void connect() : disconnect()}>
            <ConnectionIcon size={14} className={status === "stopping" ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
          </button>
        </>}
        <button type="button" aria-label="滑动模式" aria-pressed={swipeMode} title="开启后，拖动满 50px 转为方向键滑动，按住可长按" disabled={!connected}
          onClick={() => setSwipeMode(enabled => !enabled)}>
          <Move size={14} aria-hidden="true" />
        </button>
        <button type="button" aria-label="返回" aria-keyshortcuts="Escape" title="返回（Esc）" disabled={backDisabled} onClick={() => void sendAndroidBack()}><ArrowLeft size={14} /></button>
        {!secondary && ([["主页", House, () => key(3)], ["最近任务", Square, () => key(187)]] as const).map(([label, Icon, action]) =>
          <button key={label} aria-label={label} title={label} disabled={!connected} onClick={action}><Icon size={14} /></button>)}
        <button type="button" aria-label="手机屏幕电源" title="手机屏幕电源" disabled={!connected || screenPowerPending} onClick={toggleScreenPower}>
          <Power size={14} aria-hidden="true" />
        </button>

        <button aria-label="投屏全屏" title="投屏全屏（Esc 退出）" disabled={!connected} onClick={toggleFullscreen}><Maximize size={14} /></button>
        {secondary && <button type="button" aria-label={alwaysOnTop ? "取消窗口置顶" : "窗口置顶"}
          aria-pressed={alwaysOnTop} title={alwaysOnTop ? "取消窗口置顶" : "窗口置顶"}
          disabled={changingAlwaysOnTop} onClick={() => void toggleAlwaysOnTop()}><Pin size={14} aria-hidden="true" /></button>}
        {!secondary && <>
          <button aria-label="文件管理" title="文件管理" aria-pressed={filesOpen === true} disabled={!deviceReady} onClick={() => { setFilesOpen(open => !open); setAppsOpen(minimizeSidebar); setRecentsOpen(minimizeSidebar); }}><FolderOpen size={14} aria-hidden="true" /></button>
          <button aria-label="应用管理" title="应用管理" aria-pressed={appsOpen === true} disabled={!deviceReady} onClick={() => { setAppsOpen(open => !open); setFilesOpen(minimizeSidebar); setRecentsOpen(minimizeSidebar); }}><Package size={14} aria-hidden="true" /></button>
          <button aria-label="最近任务投屏" title="最近任务投屏" aria-pressed={recentsOpen === true} disabled={!deviceReady} onClick={() => { setRecentsOpen(open => !open); setFilesOpen(minimizeSidebar); setAppsOpen(minimizeSidebar); }}><History size={14} aria-hidden="true" /></button>
        </>}
      </div>
      {!secondary && status === "idle" && <div className="android-toolbar-actions">
        <button type="button" aria-label="刷新设备" title="刷新设备并尝试恢复离线连接" data-allow-keyboard-focus tabIndex={0} disabled={refreshing || wifiBusy} onClick={() => void refresh(true)}>
          <RefreshCw size={14} className={refreshing ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
        </button>
      </div>}
    </div>
    {fullscreen && fullscreenHint && <div role="status" className="pointer-events-none absolute bottom-6 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-sm bg-ide-video-bg/60 px-3 py-2 text-ui-sm/4 text-ide-text-on-accent">{swipeMode ? "拖动滑动 · 短距离点击" : "方向键滑动 · 空格单击，连按两次双击"} · Esc 退出</div>}
    {error && <div role="alert" className="shrink-0 break-words border-b border-ide-panel-border p-2 text-ui-sm/4 text-ide-status-red">{error}</div>}
    {status === "idle" && deviceError && <div role="alert" className="shrink-0 break-words border-b border-ide-panel-border p-2 text-ui-sm/4 text-ide-status-red">{deviceError}</div>}
    <div className="flex min-h-0 min-w-0 flex-1">
    <div ref={mirrorStage} className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden" style={{ containerType: "size" }}>
      {(connected || videoStatus === "disconnected") && <div className="pointer-events-none absolute left-2 top-2 z-10 flex max-w-[calc(100%_-_1rem)] select-none flex-wrap items-center gap-x-2 rounded-sm bg-ide-video-bg/60 px-2 py-1 text-ui-sm/4 text-ide-text-on-accent">
        <span key={videoActivity} aria-hidden="true" className={`size-1.5 shrink-0 rounded-full bg-current ${videoActivity ? "android-mirror-transfer-pulse" : ""} ${
          videoStatus === "disconnected" ? "text-ide-status-red" :
          videoStatus === "stalled" ? "text-ide-status-yellow" :
          videoStatus === "streaming" ? "text-ide-status-green" : ""
        }`} />
        {connected && <span className="whitespace-nowrap font-mono tabular-nums" title="每秒实际绘制的投屏帧数">{fps} FPS</span>}
        <span role="status" className={videoStatus === "streaming" ? "sr-only" : undefined}>
          {mirrorStatusLabels[videoStatus]}
        </span>
        {connected && (videoStatus === "idle" || videoStatus === "stalled") &&
          <button type="button" className="ide-control pointer-events-auto grid size-6 place-items-center rounded-sm"
            aria-label="重新获取画面" title="重新获取画面" onClick={refreshVideo}><RefreshCw size={14} aria-hidden="true" /></button>}
      </div>}
      <canvas ref={canvas} data-android-mirror-input="true" tabIndex={connected ? 0 : -1} aria-label="Android 画面，点击后可使用键盘控制"
        className={`${dimensions.width ? "block" : "hidden"} shrink-0 touch-none bg-ide-video-bg outline-none focus-visible:outline-none`}
        // 将画布自身尺寸设为可用区域，使触摸坐标
        // 在旋转或面板调整尺寸后仍与图像使用相同边界。
        style={{
          width: dimensions.width ? `min(100cqw, calc(100cqh * ${dimensions.width / dimensions.height}))` : "auto",
          height: dimensions.width ? `min(100cqh, calc(100cqw * ${dimensions.height / dimensions.width}))` : "auto",
          aspectRatio: dimensions.width ? `${dimensions.width}/${dimensions.height}` : undefined,
        }}
        onContextMenu={e => e.preventDefault()}
        onPointerDown={e => {
          if (!connected || pointer.current !== null || (e.button !== 0 && e.button !== 2)) return;
          e.preventDefault(); e.currentTarget.focus();
          if (gesture.current) return;
          const rightButton = e.button === 2;
          const swipeStart = swipeMode || rightButton
            ? normalizedSwipePoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
            : undefined;
          pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dragged: false, swipeStart, rightButton };
          if (localStorage.getItem(pointerDiagnosticsKey) === "true") {
            pointerDiagnostics.current = { moves: 0, queuedMoves: 0, maxDistance: 0, startedAt: performance.now(), queueWaitMs: 0 };
          }
          e.currentTarget.setPointerCapture(e.pointerId);
          if (!swipeStart) send(touch(e, 0));
          else {
            const current = pointer.current;
            if (!rightButton) {
              current.pendingDown = touch(e, 0);
              current.holdTimer = window.setTimeout(() => {
                if (pointer.current !== current || current.dragged || !current.pendingDown) return;
                lastTouch.current = current.pendingDown;
                send(current.pendingDown);
              }, holdDelayMs);
            }
            lastTouch.current = null;
          }
        }}
        onPointerMove={e => {
          const current = pointer.current;
          if (current?.id !== e.pointerId) return;
          const distance = Math.hypot(e.clientX - current.x, e.clientY - current.y);
          current.dragged ||= current.rightButton
            ? distance >= swipeThreshold(e.currentTarget.getBoundingClientRect())
            : current.swipeStart ? distance >= swipeDistancePx : distance > 8;
          if (pointerDiagnostics.current) {
            pointerDiagnostics.current.moves++;
            pointerDiagnostics.current.maxDistance = Math.max(pointerDiagnostics.current.maxDistance, distance);
          }
          if (!current.swipeStart) {
            lastMove.current = touch(e, 2);
            if (pendingMove.current === null) pendingMove.current = requestAnimationFrame(() => {
              pendingMove.current = null; if (lastMove.current) send(lastMove.current); lastMove.current = null;
            });
          }
        }}
        onPointerUp={e => {
          const current = pointer.current;
          if (current?.id === e.pointerId) {
            const deltaX = e.clientX - current.x;
            const deltaY = e.clientY - current.y;
            const distance = Math.hypot(deltaX, deltaY);
            if (current.swipeStart) {
              if (lastTouch.current) {
                releasePointer();
                return;
              }
              const threshold = current.rightButton ? swipeThreshold(e.currentTarget.getBoundingClientRect()) : swipeDistancePx;
              if (distance >= threshold) {
                releasePointer();
                const action = Math.abs(deltaX) > Math.abs(deltaY)
                  ? deltaX < 0 ? "left" : "right"
                  : deltaY < 0 ? "up" : "down";
                void startGesture(action, { start: current.swipeStart });
                return;
              }
              if (current.rightButton) {
                releasePointer();
                if (!current.dragged) void sendAndroidBack();
                return;
              }
              if (current.pendingDown) {
                lastTouch.current = current.pendingDown;
                send(current.pendingDown);
              }
            } else {
              if (lastMove.current) send(lastMove.current);
              else if (current.dragged || distance > 8) send(touch(e, 2));
              lastTouch.current = touch(e, 1);
            }
            releasePointer();
            if (current.dragged || distance > 8) return;
            const stage = mirrorStage.current;
            if (stage) {
              const rect = stage.getBoundingClientRect();
              setImePosition({
                x: Math.max(8, Math.min(92, ((e.clientX - rect.left) / rect.width) * 100)),
                y: Math.max(4, Math.min(88, ((e.clientY - rect.top) / rect.height) * 100)),
              });
            }
            activateIme();
          }
        }}
        onPointerCancel={e => { if (pointer.current?.id === e.pointerId) { if (pointerDiagnostics.current) pointerDiagnostics.current.cancelReason = "pointercancel"; releasePointer(); } }}
        onLostPointerCapture={e => { if (pointer.current?.id === e.pointerId) { if (pointerDiagnostics.current) pointerDiagnostics.current.cancelReason = "lostpointercapture"; releasePointer(); } }}
        onBlur={() => { if (pointerDiagnostics.current) pointerDiagnostics.current.cancelReason = "blur"; releasePointer(); }}
        onKeyDown={e => {
          if (!connected || e.nativeEvent.isComposing) return;
          e.stopPropagation();
          const keys: Record<string, number> = { Enter: 66, Backspace: 67, Delete: 112, Tab: 61, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Home: 3 };
          if (keys[e.key]) { e.preventDefault(); key(keys[e.key]); }
          else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
            e.preventDefault();
            insertImeText(e.key);
          }
        }} />
      {connected && imeOpen && <div
          className={`absolute z-20 flex -translate-x-1/2 items-center rounded-sm border border-ide-panel-border bg-ide-bg p-1 text-ui-sm/4 text-ide-text-on-accent shadow-popover ${imeText.length ? "" : "pointer-events-none opacity-0"}`}
          style={{
            left: `${imePosition.x}%`,
            top: `calc(${imePosition.y}% + 12px)`,
            width: imeText.length ? `min(calc(${imeText.length}ch + 1rem), calc(100% - 1rem))` : "1px",
            padding: imeText.length ? undefined : 0,
            borderWidth: imeText.length ? undefined : 0,
            boxShadow: imeText.length ? undefined : "none",
          }}
        >
        <input
          ref={imeInput}
          data-android-mirror-input="true"
          aria-label="电脑端中文输入"
          autoComplete="off"
          onPaste={event => {
            const text = event.clipboardData.getData("text/plain");
            event.preventDefault();
            console.info("[android-mirror][clipboard] input-paste", clipboardTextStats(text));
            sendClipboardText(text);
          }}
          className={`w-full min-w-0 bg-transparent outline-none focus:border-ide-accent ${imeText.length ? "px-1 py-1" : "p-0"}`}
          onCompositionStart={event => {
            imeComposingRef.current = true;
            // 组合输入框只保留当前拼音，避免上一次确认的汉字成为下一次输入内容。
            clearImeInput(event.currentTarget);
          }}
          onCompositionUpdate={event => setImeText(event.currentTarget.value || event.data)}
          onCompositionEnd={event => {
            imeComposingRef.current = false;
            const committed = event.data;
            if (committed) {
              imeCommittedRef.current = committed;
              sendText(committed);
              // 包括 Shift 确认的英文在内，已提交的文字发送后立即清空，并通过引用避免后续 input 事件重复发送。
              clearImeInput(event.currentTarget);
              setTimeout(() => { if (imeCommittedRef.current === committed) imeCommittedRef.current = ""; }, 0);
            } else {
              clearImeInput(event.currentTarget);
            }
          }}
          onInput={event => {
            const input = event.currentTarget;
            const previous = imeTextRef.current;
            const next = input.value;
            if (!imeComposingRef.current) {
              console.info("[android-mirror][clipboard] input-event", {
                inputType: event.nativeEvent.inputType,
                value: clipboardTextStats(next),
                data: event.nativeEvent.data == null ? null : clipboardTextStats(event.nativeEvent.data),
              });
            }
            imeTextRef.current = next;
            if (imeComposingRef.current || event.nativeEvent.isComposing) {
              setImeText(next);
              return;
            }
            setImeText("");
            if (event.nativeEvent.inputType === "deleteContentBackward" || event.nativeEvent.inputType === "deleteContentForward") {
              clearImeInput(input);
              key(event.nativeEvent.inputType === "deleteContentForward" ? 112 : 67);
              return;
            }
            const inserted = event.nativeEvent.data || (next.startsWith(previous) ? next.slice(previous.length) : "");
            if (inserted === imeCommittedRef.current) {
              imeCommittedRef.current = "";
              clearImeInput(input);
            } else if (inserted) {
              sendText(inserted);
              // 普通字符已经直接发送到手机，不应留在候选输入框中。
              clearImeInput(input);
            }
          }}
          onKeyDown={event => {
            if (imeComposingRef.current || event.nativeEvent.isComposing) return;
            const keys: Record<string, number> = { Enter: 66, Backspace: 67, Delete: 112, Tab: 61, " ": 62, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Home: 3 };
            const code = keys[event.key];
            if (code === undefined) return;
            if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home") {
              key(code);
              return;
            }
            event.preventDefault();
            // 这些按键由 Android 处理，输入框只作为电脑端焦点，不保留按键字符。
            if (event.key === "Backspace" || event.key === "Delete" || event.key === "Enter" || event.key === "Tab" || event.key === " ") {
              clearImeInput(event.currentTarget);
            }
            key(code);
          }}
        />
      </div>}
      {!dimensions.width && <div role="status" className="max-w-sm p-4 text-center text-ui-sm/4 leading-6 text-ide-text-secondary">
        {status === "stopping" ? "正在断开连接…" : status === "connecting" ? "正在连接设备…" : connected ? "等待手机画面…" : null}
        {!secondary && status === "idle" && !refreshing && !deviceError && discoveredDevices &&
          (selectedSerial && !selectedDevice ? <p className="text-ide-status-yellow">已选手机已断开，请重新连接或选择其他手机</p>
            : !devices.length && <p className="text-ide-status-yellow">ADB 未发现设备</p>)}
        {status === "idle" && methodDevices.some(device => device.status === "unauthorized") && <p className="text-ide-status-yellow">{method === "usb" ? "请在手机上允许 USB 调试" : "请在手机上授权无线调试"}</p>}
        {status === "idle" && methodDevices.some(device => device.status === "offline") && <p className="text-ide-status-yellow">设备离线，请刷新设备</p>}
        {status === "idle" && methodDevices.some(device => device.status === "version_unknown") && <p className="text-ide-status-yellow">无法读取 Android 版本，请刷新设备</p>}
      </div>}
    </div>
    {tabOpen && filesOpen !== null && serial && <div className={deviceReady && filesOpen && !fullscreen ? "contents" : "hidden"}>
      <PanelErrorBoundary key={serial} panelName="手机文件管理" className="android-mirror-sidebar h-full border-l border-ide-panel-border"
        onClose={() => setFilesOpen(null)}>
        <AndroidFileManager serial={serial} visible={deviceReady && filesOpen && active && !fullscreen} onMinimize={() => setFilesOpen(false)} />
      </PanelErrorBoundary>
    </div>}
    {tabOpen && appsOpen !== null && serial && <div className={deviceReady && appsOpen && !fullscreen ? "contents" : "hidden"}>
      <AndroidAppManager key={serial} serial={serial} visible={deviceReady && appsOpen && active && !fullscreen} onMinimize={() => setAppsOpen(false)} />
    </div>}
    {tabOpen && recentsOpen !== null && serial && <div className={deviceReady && recentsOpen && !fullscreen ? "contents" : "hidden"}><AndroidRecentApps
      key={serial} serial={serial} deviceReady={deviceReady} maxSize={maxSize} visible={deviceReady && recentsOpen && active && !fullscreen}
      onOpenWindow={() => { if (status === "idle") void connect(); }} onMinimize={() => setRecentsOpen(false)}
    /></div>}
    </div>
    <div className={`${fullscreen ? "hidden" : ""} shrink-0 border-t border-ide-panel-border px-2 py-1 text-ui-xs text-ide-text-muted`} role="status">
      {connected ? `${serial} · ${dimensions.width} × ${dimensions.height} · 自适应` : status === "stopping" ? "正在断开连接" : status === "connecting" ? "正在启动 scrcpy" : "未连接"}
      {tabAudio && (tabAudio.device.physical_serial ?? tabAudio.device.serial) === connection.current?.audioRoute?.deviceKey
        ? <span title="其他应用仍可能按 Android 的音频路由在手机上播放">{` · ${tabAudio.started ? "手机外发音源" : "正在切换手机外发音源"}「${tabAudio.tab.title}」`}</span>
        : audioStatus && ` · ${audioStatus}${audioStatus === "声音由电脑播放" ? phoneAudioEnabled ? "，手机外发声音已开启" : "，手机外发声音已关闭" : ""}`}
      {connected && <span> · 方向键滑动，空格单击，连按两次双击，Esc 返回</span>}
    </div>
  </div>;
  // 保持 canvas 节点稳定，避免全屏切换时替换已转移到 Worker 的 OffscreenCanvas。
  return content;
}
