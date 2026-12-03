import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useAndroidAlertStore } from "./androidAlertStore";
import { MIRROR_HOME, MUSIC_HOME, VIDEO_HOME, type Tab } from "./workspaceStore";
import { showError } from "@/utils/dialogs";

export interface AndroidDevice {
  serial: string;
  model: string;
  status: string;
}

type PlaybackStatus = "connecting" | "waiting" | "playing" | "unsupported" | "stopping";

interface Playback {
  id: string;
  tabId: string;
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
  toggle: () => void;
}

export const useAndroidTabAudioStore = create<{
  deviceSerial: string;
  labels: Record<string, string>;
  playback: Playback | null;
  musicEvent: MusicPlaybackEvent | null;
  mirrorAudioByPane: Record<"left" | "right", MirrorAudioControl | null>;
}>(() => ({
  deviceSerial: "",
  labels: {},
  playback: null,
  musicEvent: null,
  mirrorAudioByPane: { left: null, right: null },
}));

const store = useAndroidTabAudioStore;
export const tabAudioAvailable = /^Win/.test(navigator.platform);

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

export async function listConnectedAndroidDevices() {
  const devices = await invoke<AndroidDevice[]>("mirror_devices", { recover: false });
  return devices.filter(device => device.status === "device");
}

export async function stopAndroidTabAudio() {
  const playback = store.getState().playback;
  if (!playback) return;
  store.setState({ playback: { ...playback, status: "stopping" } });
  try {
    await invoke("android_tab_audio_stop", { id: playback.id });
    if (store.getState().playback?.id === playback.id) store.setState({ playback: null, musicEvent: null });
  } catch (error) {
    if (store.getState().playback?.id === playback.id) store.setState({ playback });
    void showError(String(error));
  }
}

export function registerTabAudioSource(tabId: string, label: string) {
  store.setState(state => ({ labels: { ...state.labels, [tabId]: label } }));
  return () => {
    const state = store.getState();
    if (state.labels[tabId] !== label) return;
    const labels = { ...state.labels };
    delete labels[tabId];
    store.setState({ labels });
    if (state.playback?.tabId === tabId) void stopAndroidTabAudio();
  };
}

export async function startAndroidTabAudio(tab: Tab) {
  const current = store.getState().playback;
  if (!supportsTabAudio(tab) || current?.tabId === tab.id ||
      current?.status === "connecting" || current?.status === "stopping") return;
  try {
    const local = tab.browser?.url === MUSIC_HOME || tab.browser?.url === VIDEO_HOME;
    const source = store.getState().labels[tab.id];
    if (!source) throw new Error("请先打开该标签页并等待加载完成。");
    const label = local ? null : source;
    const localSource = local ? source : null;
    const devices = await listConnectedAndroidDevices();
    const preferred = store.getState().deviceSerial || useAndroidAlertStore.getState().rule?.serial;
    const device = devices.find(entry => entry.serial === preferred)
      ?? (devices.length === 1 ? devices[0] : undefined);
    if (!device) throw new Error("请在「设置 → 安卓连接」选择已连接的安卓设备。");
    if (store.getState().playback !== current) return;
    if (current) await stopAndroidTabAudio();
    if (store.getState().playback || store.getState().labels[tab.id] !== source) return;
    const id = crypto.randomUUID();
    const events = new Channel<string>();
    events.onmessage = event => {
      const playback = store.getState().playback;
      if (playback?.id !== id) return;
      if (event === "ended" || event.startsWith("error:")) {
        store.setState({ playback: null, musicEvent: null });
        if (event.startsWith("error:") && playback.status !== "stopping") void showError(event.slice(6));
      } else if (playback.status !== "stopping" && (event === "waiting" || event === "playing" || event === "unsupported")) {
        store.setState({ playback: { ...playback, status: event } });
      } else if (playback.status !== "stopping" && event.startsWith("music:")) {
        const [kind, generation, seek, position, duration, playing] = event.split(" ");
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
    store.setState({ deviceSerial: device.serial, playback: { id, tabId: tab.id, device, status: "connecting" } });
    try {
      await invoke("android_tab_audio_start", { id, label, localSource, serial: device.serial, events });
      const playback = store.getState().playback;
      if (playback?.id === id) store.setState({ playback: { ...playback, started: true } });
    } catch (error) {
      if (store.getState().playback?.id === id) store.setState({ playback: null });
      throw error;
    }
  } catch (error) {
    void showError(error instanceof Error ? error.message : String(error));
  }
}
