import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { IBuffer } from "@xterm/xterm";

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

export async function playAndroidAlert(serial: string) {
  if (useAndroidAlertStore.getState().playing) return;
  useAndroidAlertStore.setState({ playing: true, message: "", failed: false });
  try {
    await invoke("android_play_alert", { serial });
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
