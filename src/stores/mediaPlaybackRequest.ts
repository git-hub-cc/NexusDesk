import { create } from "zustand";

export interface MediaPlaybackRequest {
  tabId: string;
  pane: "left" | "right";
}

export const useMediaPlaybackRequest = create<MediaPlaybackRequest | null>(() => null);

export function playRequestedMedia(media: HTMLMediaElement | null | undefined, request: MediaPlaybackRequest | undefined) {
  if (!media || !request) return;
  // 等播放器完成挂载，避免在 StrictMode 中对即将销毁的媒体节点请求播放。
  queueMicrotask(() => {
    if (!media.isConnected || useMediaPlaybackRequest.getState() !== request) return;
    useMediaPlaybackRequest.setState(null, true);
    void media.play().catch(() => {});
  });
}
