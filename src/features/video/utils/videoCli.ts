import { VIDEO_HOME, useWorkspaceStore } from "@/stores/workspaceStore";
import { CliError } from "@/utils/desktopCli";

export interface VideoPlayerRequest {
  tabId: string;
  videoId?: string;
  positionMs?: number;
  volume?: number;
  playing?: boolean;
  muted?: boolean;
  display?: "normal" | "expanded" | "fullscreen";
}

const players = new Map<string, (request: VideoPlayerRequest) => Promise<unknown>>();

export function registerVideoCliPlayer(tabId: string, handler: (request: VideoPlayerRequest) => Promise<unknown>) {
  players.set(tabId, handler);
  return () => { players.delete(tabId); };
}

export async function dispatchVideoCli(action: string, args: unknown): Promise<unknown> {
  if (action === "player-list") {
    const { leftTabs, rightTabs } = useWorkspaceStore.getState();
    return [...leftTabs, ...rightTabs].filter(tab => tab.browser?.url === VIDEO_HOME).map(tab => ({
      tabId: tab.id, title: tab.title, available: players.has(tab.id),
    }));
  }
  if (action !== "player") throw new CliError("INVALID_ARGUMENT", "未知视频桌面操作");
  const request = args as VideoPlayerRequest;
  const player = players.get(request.tabId);
  if (!player) throw new CliError("NOT_FOUND", "找不到已挂载的播放器，请打开视频标签");
  return player(request);
}

export function waitForVideoMetadata(video: HTMLVideoElement, signal: AbortSignal) {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener("loadedmetadata", loaded);
      signal.removeEventListener("abort", aborted);
    };
    const loaded = () => { cleanup(); resolve(); };
    const aborted = () => { cleanup(); reject(new CliError("SESSION_CLOSED", "视频播放器已切换或关闭")); };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new CliError("TIMED_OUT", "等待视频元数据超时"));
    }, 15_000);
    video.addEventListener("loadedmetadata", loaded);
    signal.addEventListener("abort", aborted);
  });
}
