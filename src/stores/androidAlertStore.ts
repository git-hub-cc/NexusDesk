import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { IBuffer } from "@xterm/xterm";
import { settingsStorage } from "@/utils/globalSettings";

export const androidAlertVolumeKey = "nexusdesk.android.alertVolume";

export function normalizeAndroidAlertVolume(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.round(Math.min(100, Math.max(1, value)) * 10) / 10;
}

interface AlertRule {
  sessionId: string;
  serial: string;
  fromBottom: number;
  pattern: RegExp;
}

interface AndroidAlertState {
  rule: AlertRule | null;
  previewTarget: { sessionId: string; fromBottom: number } | null;
  previewText: string | undefined;
  playing: boolean;
  message: string;
  failed: boolean;
}

export const useAndroidAlertStore = create<AndroidAlertState>(() => ({
  rule: null,
  previewTarget: null,
  previewText: undefined,
  playing: false,
  message: "",
  failed: false,
}));

export async function playAndroidAlert(serial: string, previewVolume?: number) {
  if (useAndroidAlertStore.getState().playing) return;
  useAndroidAlertStore.setState({ playing: true, message: "", failed: false });
  try {
    const storedVolume = settingsStorage.getItem(androidAlertVolumeKey);
    const volumePercent = normalizeAndroidAlertVolume(previewVolume ?? Number(storedVolume || NaN));
    await invoke("android_play_alert", { serial, volumePercent });
    useAndroidAlertStore.setState({ message: "手机内置扬声器已播放提醒音。" });
  } catch (error) {
    useAndroidAlertStore.setState({ failed: true, message: `播放失败：${String(error)}` });
  } finally {
    useAndroidAlertStore.setState({ playing: false });
  }
}

export function readAlertLine(buffer: IBuffer, fromBottom: number) {
  let row = buffer.length - 1;
  while (row >= 0 && !buffer.getLine(row)?.translateToString(true)) row--;
  while (row >= 0) {
    const end = row;
    while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
    if (--fromBottom === 0) {
      let text = "";
      for (let index = row; index <= end; index++) {
        text += buffer.getLine(index)?.translateToString(index === end) ?? "";
      }
      return { row, text };
    }
    row--;
  }
  return undefined;
}
