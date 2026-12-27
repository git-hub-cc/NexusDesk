import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useAndroidAlertStore } from "./androidAlertStore";
import { hasAndroidMirrorTab, MIRROR_HOME, MUSIC_HOME, VIDEO_HOME, useWorkspaceStore, type Tab } from "./workspaceStore";
import { showError } from "@/utils/dialogs";
import { MirrorAudio } from "@/components/editor/android/mirrorAudio";

export interface AndroidDevice {
  serial: string;
  physical_serial?: string | null;
  transport_id?: number | null;
  model: string;
  status: string;
}

type PlaybackStatus = "connecting" | "waiting" | "playing" | "unsupported" | "stopping";

interface Playback {
  id: string;
  tabId: string;
  tab: Tab;
  device: AndroidDevice;
  status: PlaybackStatus;
  started?: boolean;
}

interface MusicPlaybackEvent {
  session: string;
  generation: number;
  seek: number;
  position: number;
  duration: number;
  playing: boolean;
  ended: boolean;
}

export interface MirrorAudioControl {
  enabled: boolean;
  busy: boolean;
  device: string;
  serial: string;
  toggle: () => void;
}

export const useAndroidTabAudioStore = create<{
  deviceSerial: string;
  devices: AndroidDevice[] | null;
  deviceDiscoveryError: string;
  mirrorSessionCount: number;
  labels: Record<string, string>;
  playback: Playback | null;
  musicEvent: MusicPlaybackEvent | null;
  mirrorAudioByPane: Record<"left" | "right", MirrorAudioControl | null>;
}>(() => ({
  deviceSerial: "",
  devices: null,
  deviceDiscoveryError: "",
  mirrorSessionCount: 0,
  labels: {},
  playback: null,
  musicEvent: null,
  mirrorAudioByPane: { left: null, right: null },
}));

const store = useAndroidTabAudioStore;
let tabPhoneAudio: MirrorAudio | undefined;
export const tabAudioAvailable = /^Win/.test(navigator.platform);

export type MirrorAudioMode = "suspended" | "computer" | "phone";

export interface MirrorAudioRoute {
  deviceKey: string;
  mode: MirrorAudioMode;
  secondaryOnly?: boolean;
  setMode: (mode: MirrorAudioMode) => Promise<void>;
}

const mirrorRoutes = new Set<MirrorAudioRoute>();
const mirrorRouteErrors = new WeakSet<MirrorAudioRoute>();
let audioQueue = Promise.resolve();

function queueAudioChange(change: () => Promise<void>) {
  const result = audioQueue.then(change);
  // 仅清除队列尾部的拒绝，调用方仍通过 result 收到错误。
  audioQueue = result.catch(() => {});
  return result;
}

export function registerMirrorAudio(route: MirrorAudioRoute) {
  mirrorRoutes.add(route);
  return () => { mirrorRoutes.delete(route); };
}

export function restoreMirrorAudio() {
  return queueAudioChange(resumeComputerAudio);
}

export function refreshMirrorAudioRoute(route: MirrorAudioRoute) {
  return queueAudioChange(async () => {
    if (!mirrorRoutes.has(route)) return;
    if (route.secondaryOnly) {
      const { device } = store.getState().playback ?? {};
      if ((device?.physical_serial ?? device?.serial) === route.deviceKey) await stopTabPlayback();
      await suspendMirrorAudio(route.deviceKey, route);
    }
    await route.setMode(route.mode === "suspended" ? "computer" : route.mode);
    mirrorRouteErrors.delete(route);
  }).catch(error => {
    if (mirrorRoutes.has(route) && route.secondaryOnly && !mirrorRouteErrors.has(route)) {
      mirrorRouteErrors.add(route);
      void showError(`副屏应用音频隔离失败：${String(error)}`);
    }
    throw error;
  });
}

async function resumeComputerAudio() {
  const inUse = new Set([...mirrorRoutes].filter(route => route.mode !== "suspended").map(route => route.deviceKey));
  const playback = store.getState().playback;
  if (playback) inUse.add(playback.device.physical_serial ?? playback.device.serial);
  for (const route of mirrorRoutes) {
    if (inUse.has(route.deviceKey)) continue;
    try {
      await route.setMode("computer");
      if (route.mode === "computer") inUse.add(route.deviceKey);
    } catch (error) {
      // 投屏面板显示路由错误，继续恢复其他设备。
      console.warn("Cannot resume Android mirror audio on computer", error);
    }
  }
}

async function suspendMirrorAudio(deviceKey: string, except?: MirrorAudioRoute) {
  for (const route of mirrorRoutes) {
    if (route.deviceKey === deviceKey && route !== except) await route.setMode("suspended");
  }
}

function audioRestoreError(error: unknown, restoreError: unknown) {
  console.warn("Android audio switch and rollback failed", { error, restoreError });
  return new AggregateError([error, restoreError], "切换失败，且未能恢复原音频输出。");
}

export function toggleMirrorPhoneAudio(route: MirrorAudioRoute) {
  return queueAudioChange(async () => {
    if (!mirrorRoutes.has(route) || [...mirrorRoutes].some(item =>
      item.deviceKey === route.deviceKey && item.secondaryOnly)) return;
    const playback = store.getState().playback;
    const playbackDevice = playback?.device;
    const sameDevice = (playbackDevice?.physical_serial ?? playbackDevice?.serial) === route.deviceKey;
    const previous = [...mirrorRoutes].find(item => item.deviceKey === route.deviceKey && item.mode !== "suspended");
    const previousMode = previous?.mode;
    try {
      if (route.mode === "phone") {
        await route.setMode("computer");
      } else {
        await suspendMirrorAudio(route.deviceKey, route);
        if (sameDevice) await stopTabPlayback();
        if (mirrorRoutes.has(route)) await route.setMode("phone");
      }
    } catch (error) {
      try {
        if (previous && previousMode && mirrorRoutes.has(previous)) {
          await previous.setMode(previousMode);
        } else if (playback && sameDevice && !store.getState().playback) {
          await startTabPlayback(playback.tab, false, playback.device.serial);
        }
      } catch (restoreError) {
        throw audioRestoreError(error, restoreError);
      }
      throw error;
    } finally {
      await resumeComputerAudio();
    }
  });
}

export interface PhoneMusicTrack {
  path: string;
  generation: number;
  seek: number;
  positionMs: number;
  playing: boolean;
  looping: boolean;
  volume: number;
}

export function updatePhoneMusic(id: string, revision: number, track: PhoneMusicTrack | null) {
  return invoke("android_tab_music_update", { id, update: { revision, track } });
}

export function supportsTabAudio(tab: Tab) {
  const url = tab.browser?.url ?? "";
  return url === MIRROR_HOME || (tabAudioAvailable && (url === MUSIC_HOME || url === VIDEO_HOME || /^https?:\/\//i.test(url)));
}

let deviceRequest: Promise<AndroidDevice[]> | undefined;
let recoveryRequest: Promise<AndroidDevice[]> | undefined;
let devicesReadAt = -Infinity;
const deviceListeners = new Set<() => void | Promise<unknown>>();
let deviceTracker: (() => void) | undefined;
let scheduleDiscoveryFallback: (() => void) | undefined;
let trackingCommand = Promise.resolve();

function trackAndroidDevices() {
  let stopped = false;
  let timer: number | undefined;
  let fallback: number | undefined;
  let restart: number | undefined;
  let tracking = false;
  const changed = async () => {
    await (recoveryRequest ?? deviceRequest)?.catch(() => {});
    if (!stopped) await Promise.allSettled([...deviceListeners].map(listener => listener()));
  };
  const scheduleFallback = () => {
    if (stopped || fallback !== undefined || (tracking && !store.getState().deviceDiscoveryError)) return;
    fallback = window.setTimeout(async () => {
      fallback = undefined;
      await changed();
      scheduleFallback();
    }, 5000);
  };
  const events = new Channel<boolean>();
  events.onmessage = healthy => {
    if (stopped) return;
    tracking = healthy;
    if (tracking && fallback !== undefined) {
      window.clearTimeout(fallback);
      fallback = undefined;
    }
    if (timer !== undefined) return;
    timer = window.setTimeout(async () => {
      timer = undefined;
      await changed();
      scheduleFallback();
    }, 100);
  };
  const start = () => {
    trackingCommand = trackingCommand.then(async () => {
      if (stopped) return;
      try {
        await invoke("mirror_track_devices", { events });
      } catch (error) {
        console.warn("Cannot track Android devices:", error);
        if (stopped) return;
        restart = window.setTimeout(() => {
          restart = undefined;
          start();
        }, 5000);
      }
    });
  };
  start();
  scheduleDiscoveryFallback = scheduleFallback;
  scheduleFallback();
  return () => {
    stopped = true;
    scheduleDiscoveryFallback = undefined;
    if (timer !== undefined) window.clearTimeout(timer);
    if (fallback !== undefined) window.clearTimeout(fallback);
    if (restart !== undefined) window.clearTimeout(restart);
    trackingCommand = trackingCommand.then(() => invoke<void>("mirror_track_devices", { events: null }))
      .catch(error => console.warn("Cannot stop Android device tracking:", error));
  };
}

export function watchAndroidDevices(listener: () => void | Promise<unknown>) {
  deviceListeners.add(listener);
  deviceTracker ??= trackAndroidDevices();
  return () => {
    deviceListeners.delete(listener);
    if (!deviceListeners.size) {
      deviceTracker?.();
      deviceTracker = undefined;
    }
  };
}

export function refreshAndroidDevices({ recover = false, maxAgeMs = 0 } = {}): Promise<AndroidDevice[]> {
  if (recoveryRequest) return recoveryRequest;
  if (deviceRequest && !recover) return deviceRequest;
  const { devices, deviceDiscoveryError } = store.getState();
  if (!recover && devices && !deviceDiscoveryError && performance.now() - devicesReadAt < maxAgeMs) {
    return Promise.resolve(devices);
  }
  const load = async () => {
    try {
      const startup = store.getState().devices === null;
      const devices = await invoke<AndroidDevice[]>("mirror_devices", { recover, startup });
      devicesReadAt = performance.now();
      store.setState({ devices, deviceDiscoveryError: "" });
      return devices;
    } catch (error) {
      store.setState({ deviceDiscoveryError: String(error) || "ADB 设备查询失败。" });
      scheduleDiscoveryFallback?.();
      throw error;
    }
  };
  if (recover) {
    // 等普通枚举结束后再执行恢复，避免旧结果覆盖恢复后的设备列表。
    recoveryRequest = (deviceRequest ? deviceRequest.then(load, load) : load())
      .finally(() => { recoveryRequest = undefined; });
    return recoveryRequest;
  }
  deviceRequest = load().finally(() => { deviceRequest = undefined; });
  return deviceRequest;
}

export async function listConnectedAndroidDevices() {
  const devices = await refreshAndroidDevices();
  return devices.filter(device => device.status === "device");
}

async function stopTabPlayback() {
  const playback = store.getState().playback;
  if (!playback) return;
  store.setState({ playback: { ...playback, status: "stopping" } });
  try {
    await invoke("android_tab_audio_stop", { id: playback.id });
    if (store.getState().playback?.id === playback.id) clearTabPlayback();
  } catch (error) {
    if (store.getState().playback?.id === playback.id) store.setState({ playback });
    else return;
    throw error;
  }
}

function clearTabPlayback() {
  const audio = tabPhoneAudio;
  tabPhoneAudio = undefined;
  store.setState({ playback: null, musicEvent: null });
  void audio?.close().catch(() => {});
}

export function stopAndroidTabAudio() {
  return queueAudioChange(async () => {
    try {
      await stopTabPlayback();
      await resumeComputerAudio();
    } catch (error) {
      void showError(String(error));
    }
  });
}

export function registerTabAudioSource(tabId: string, label: string) {
  store.setState(state => ({ labels: { ...state.labels, [tabId]: label } }));
  return () => {
    const state = store.getState();
    if (state.labels[tabId] !== label) return;
    const labels = { ...state.labels };
    delete labels[tabId];
    store.setState({ labels });
    if (state.playback?.tabId === tabId) {
      void queueAudioChange(async () => {
        if (store.getState().playback?.tabId !== tabId) return;
        await stopTabPlayback();
        await resumeComputerAudio();
      }).catch(error => { void showError(String(error)); });
    }
  };
}

export function startAndroidTabAudio(tab: Tab) {
  return queueAudioChange(() => startTabPlayback(tab)).catch(error => {
    void showError(error instanceof Error ? error.message : String(error));
  });
}

async function startTabPlayback(tab: Tab, restoreOnFailure = true, serial?: string) {
  const current = store.getState().playback;
  if (!supportsTabAudio(tab) || tab.browser?.url === MIRROR_HOME || current?.tabId === tab.id) return;
  let previousMirror: MirrorAudioRoute | undefined;
  const restorePrevious = async () => {
    if (!restoreOnFailure || store.getState().playback) return;
    if (previousMirror && mirrorRoutes.has(previousMirror)) await previousMirror.setMode("phone");
    if (current) await startTabPlayback(current.tab, false, current.device.serial);
  };
  try {
    const local = tab.browser?.url === MUSIC_HOME || tab.browser?.url === VIDEO_HOME;
    const source = store.getState().labels[tab.id];
    if (!source) throw new Error("请先打开该标签页并等待加载完成。");
    const label = local ? null : source;
    const localSource = local ? source : null;
    const devices = await listConnectedAndroidDevices();
    const preferred = serial ?? (store.getState().deviceSerial || useAndroidAlertStore.getState().rule?.serial);
    const device = devices.find(entry => entry.serial === preferred)
      ?? (!preferred && new Set(devices.map(entry => entry.physical_serial ?? entry.serial)).size === 1 ? devices[0] : undefined);
    if (!device) throw new Error("请在「设置 → 安卓连接」选择已连接的安卓设备。");
    if (store.getState().labels[tab.id] !== source) return;
    const deviceKey = device.physical_serial ?? device.serial;
    if ([...mirrorRoutes].some(route => route.deviceKey === deviceKey && route.secondaryOnly)) {
      throw new Error("该设备正在为副屏应用单独传送声音。");
    }
    const id = crypto.randomUUID();
    const audioReturn = localSource !== "music";
    const audio = audioReturn ? new MirrorAudio(id) : undefined;
    try {
      await audio?.resume();
      if (store.getState().labels[tab.id] !== source) return;
      previousMirror = [...mirrorRoutes].find(route => route.deviceKey === deviceKey && route.mode === "phone");
      await suspendMirrorAudio(deviceKey);
      await stopTabPlayback();
      if (store.getState().labels[tab.id] !== source) {
        await restorePrevious();
        return;
      }
      tabPhoneAudio = audio;
    } finally {
      if (audio && tabPhoneAudio !== audio) void audio.close().catch(() => {});
    }
    const phoneAudio = new Channel<ArrayBuffer>();
    phoneAudio.onmessage = packet => {
      if (!audio || !packet.byteLength || store.getState().playback?.id !== id) return;
      try { audio.play(packet); }
      catch (error) {
        void stopAndroidTabAudio();
        void showError(String(error));
      }
    };
    const events = new Channel<string>();
    let hasPlayed = false;
    events.onmessage = event => {
      const playback = store.getState().playback;
      if (playback?.id !== id) return;
      if (event === "ended" || event.startsWith("error:")) {
        if (playback.status === "stopping") return;
        clearTabPlayback();
        const error = event.startsWith("error:") ? new Error(event.slice(6)) : undefined;
        void queueAudioChange(async () => {
          try {
            if (error && !hasPlayed) await restorePrevious();
          } finally {
            await resumeComputerAudio();
          }
        }).then(() => {
          if (error) void showError(error.message);
        }).catch(restoreError => {
          void showError(audioRestoreError(error, restoreError).message);
        });
      } else if (event === "ready" && playback.status !== "stopping") {
        store.setState({ playback: { ...playback, started: true } });
      } else if (playback.status !== "stopping" && (event === "waiting" || event === "playing" || event === "unsupported")) {
        if (event === "playing") hasPlayed = true;
        store.setState({ playback: { ...playback, status: event } });
      } else if (playback.status !== "stopping" && event.startsWith("music:")) {
        const [kind, generation, seek, position, duration, playing] = event.split(" ");
        if (playing === "1") hasPlayed = true;
        store.setState({
          playback: { ...playback, status: playing === "1" ? "playing" : "waiting" },
          musicEvent: {
            session: id,
            generation: Number(generation),
            seek: Number(seek),
            position: Number(position) / 1000,
            duration: Number(duration) / 1000,
            playing: playing === "1",
            ended: kind === "music:ended",
          },
        });
      }
    };
    store.setState({
      ...(hasAndroidMirrorTab(useWorkspaceStore.getState()) ? {} : { deviceSerial: device.serial }),
      playback: { id, tabId: tab.id, tab, device, status: "connecting" },
    });
    try {
      await invoke("android_tab_audio_start", {
        id, label, localSource, serial: device.serial, events, phoneAudio,
        audioReturn,
      });
    } catch (error) {
      if (store.getState().playback?.id === id) clearTabPlayback();
      throw error;
    }
  } catch (error) {
    try {
      await restorePrevious();
    } catch (restoreError) {
      throw audioRestoreError(error, restoreError);
    }
    throw error;
  } finally {
    await resumeComputerAudio();
  }
}
