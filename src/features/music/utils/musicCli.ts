import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { GDStudioVerificationRequired, searchGDStudio } from "./gdMusic";
import { MUSIC_HOME, useWorkspaceStore } from "@/stores/workspaceStore";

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

interface MusicRequest {
  id: string;
  action: "search-online" | "player" | "player-list";
  args: PlayerRequest & { query: string; page?: number };
}

export class MusicCliError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const players = new Map<string, (request: PlayerRequest) => Promise<unknown>>();

export function registerMusicCliPlayer(tabId: string, handler: (request: PlayerRequest) => Promise<unknown>) {
  players.set(tabId, handler);
  return () => { players.delete(tabId); };
}

async function dispatch({ action, args }: MusicRequest): Promise<unknown> {
  if (action === "search-online") {
    const page = args.page ?? 1;
    const tracks = await searchGDStudio(args.query, (page - 1) * 30);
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
  const player = players.get(args.tabId);
  if (!player) throw new MusicCliError("NOT_FOUND", "找不到已挂载的播放器，请打开音乐标签");
  return player(args);
}

export function listenMusicCli() {
  if (!isTauri()) return;
  let disposed = false;
  const listening = getCurrentWebview().listen<MusicRequest>("nexusdesk-cli-music", async ({ payload }) => {
    if (disposed) return;
    let result: unknown;
    try {
      result = { ok: true, data: await dispatch(payload) };
    } catch (error) {
      const code = error instanceof MusicCliError ? error.code
        : error instanceof GDStudioVerificationRequired ? "FORBIDDEN" : "UPSTREAM_ERROR";
      result = { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } };
    }
    await invoke("cli_music_reply", { id: payload.id, result }).catch(console.error);
  });
  void listening.catch(console.error);
  return () => {
    disposed = true;
    void listening.then(unlisten => unlisten()).catch(console.error);
  };
}
