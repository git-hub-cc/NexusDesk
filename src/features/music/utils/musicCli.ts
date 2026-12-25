import { GDStudioVerificationRequired, searchGDStudio } from "./gdMusic";
import { MUSIC_HOME, useWorkspaceStore } from "@/stores/workspaceStore";
import { CliError } from "@/utils/desktopCli";

export { CliError as MusicCliError };

export interface PlayerRequest {
  tabId: string;
  trackId?: string;
  playlistId?: string;
  source?: "local" | "online" | "playlist";
  step?: "previous" | "next";
  positionMs?: number;
  volume?: number;
  playing?: boolean;
  muted?: boolean;
  mode?: "list" | "single" | "shuffle";
}

const players = new Map<string, (request: PlayerRequest) => Promise<unknown>>();

export function registerMusicCliPlayer(tabId: string, handler: (request: PlayerRequest) => Promise<unknown>) {
  players.set(tabId, handler);
  return () => { players.delete(tabId); };
}

export async function dispatchMusicCli(action: string, args: unknown): Promise<unknown> {
  if (action === "search-online") {
    const { query, page = 1 } = args as { query: string; page?: number };
    const tracks = await searchGDStudio(query, (page - 1) * 30).catch(error => {
      if (error instanceof GDStudioVerificationRequired) throw new CliError("FORBIDDEN", error.message);
      throw error;
    });
    return {
      items: tracks.map(({ duration, ...track }) => ({ ...track, durationMs: Math.round(duration), downloaded: false })),
      nextPage: tracks.length === 30 ? page + 1 : null,
    };
  }
  if (action === "player-list") {
    const { leftTabs, rightTabs } = useWorkspaceStore.getState();
    return [...leftTabs, ...rightTabs].filter(tab => tab.path === MUSIC_HOME).map(tab => ({
      tabId: tab.id, title: tab.title, available: players.has(tab.id),
    }));
  }
  if (action !== "player") throw new CliError("INVALID_ARGUMENT", "未知音乐桌面操作");
  const request = args as PlayerRequest;
  const player = players.get(request.tabId);
  if (!player) throw new CliError("NOT_FOUND", "找不到已挂载的播放器，请打开音乐标签");
  return player(request);
}
