import { isRecord, isStringArray } from "../../../utils/jsonTypes";
import type { MusicTrack } from "@/utils/api";

export const GD_MUSIC_ORIGIN = "https://music.gdstudio.org";
type RequestState = {
  useBrowserSession: boolean;
  serverTime: { fetchedAt: number; timestamp: number } | null;
  signer: { fetchedAt: number; value: Promise<{ script: string; version: string }> } | null;
};
const searchState: RequestState = { useBrowserSession: true, serverTime: null, signer: null };
const playbackState: RequestState = { useBrowserSession: true, serverTime: null, signer: null };
const playback = new Map<string, { fetchedAt: number; value: Promise<string> }>();

export class GDStudioVerificationRequired extends Error {
  constructor(message?: string) {
    super(message || "音乐网站要求验证。");
  }
}

const VERIFICATION_PREFIX = "GD_MUSIC_VERIFICATION_REQUIRED:";
const FORBIDDEN_PREFIX = "GD_MUSIC_FORBIDDEN:";
class GDStudioForbidden extends Error {}

async function resource(path: string, { useBrowserSession }: RequestState): Promise<string> {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      return await invoke<string>("music_service_resource", { path, useBrowserSession });
    } catch (error) {
      if (typeof error === "string" && error.startsWith(VERIFICATION_PREFIX)) {
        throw new GDStudioVerificationRequired(error.slice(VERIFICATION_PREFIX.length));
      }
      if (typeof error === "string" && error.startsWith(FORBIDDEN_PREFIX)) {
        throw new GDStudioForbidden(error.slice(FORBIDDEN_PREFIX.length));
      }
      throw error;
    }
  }
  const response = await fetch(`${GD_MUSIC_ORIGIN}${path}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`音乐服务请求失败（HTTP ${response.status}）`);
  return response.text();
}

function scriptPath(html: string, filename: string): string {
  const sources = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)];
  for (const [, src] of sources) {
    const url = new URL(src.replace(/&amp;/g, "&"), GD_MUSIC_ORIGIN);
    if (url.origin === GD_MUSIC_ORIGIN && url.pathname === `/js/${filename}`) return url.pathname + url.search;
  }
  throw new Error(`音乐网站未提供 ${filename}，请稍后重试`);
}

async function currentSigner(state: RequestState) {
  if (!state.signer || Date.now() - state.signer.fetchedAt >= 5 * 60_000) {
    const value = (async () => {
      const html = await resource("/", state);
      const [script, player] = await Promise.all([
        resource(scriptPath(html, "crc32.min.js"), state), resource(scriptPath(html, "player.js"), state),
      ]);
      const version = /\bversion\s*:\s*["']([\d.]+)["']/.exec(player)?.[1];
      if (!version) throw new Error("无法识别音乐网站版本，请稍后重试");
      return { script, version };
    })();
    state.signer = { fetchedAt: Date.now(), value };
    void value.catch(() => { if (state.signer?.value === value) state.signer = null; });
  }
  return state.signer.value;
}

// 上游脚本仅在一次性 Worker 中运行，无法访问 DOM 或 Tauri IPC。
// 其同步 /time 请求由本地服务端时间缓存响应。
export function signerWorkerSource(script: string, version: string): string {
  return `
    self.window = { location: { hostname: ${JSON.stringify(new URL(GD_MUSIC_ORIGIN).hostname)} } };
    self.mkPlayer = { version: ${JSON.stringify(version)} };
    let timestamp;
    self.XMLHttpRequest = class {
      status = 200; readyState = 4;
      open(method, path) { if (method !== "GET" || path !== "/time") throw Error("Unsupported signer request"); }
      send() { this.responseText = String(Math.floor(timestamp / 1000)); }
      abort() {}
    };
    self.fetch = self.WebSocket = self.importScripts = undefined;
    ${script}
    self.onmessage = ({ data }) => {
      timestamp = data.timestamp;
      try { self.postMessage({ signature: crc32(data.input) }); }
      catch { self.postMessage({ error: "音乐签名脚本运行失败" }); }
    };
  `;
}

async function serviceTimestamp(state: RequestState): Promise<number> {
  const { serverTime } = state;
  const now = Date.now();
  if (serverTime && now - serverTime.fetchedAt < 5 * 60_000) return serverTime.timestamp + now - serverTime.fetchedAt;
  try {
    const seconds = (await resource("/time", state)).trim();
    if (!/^\d{10}$/.test(seconds)) throw new Error("无效的服务器时间");
    state.serverTime = { fetchedAt: Date.now(), timestamp: Number(seconds) * 1000 };
    return state.serverTime.timestamp;
  } catch (error) {
    if (error instanceof GDStudioVerificationRequired || error instanceof GDStudioForbidden) throw error;
    return Date.now();
  }
}

async function signature(input: string, state: RequestState): Promise<string> {
  const [{ script, version }, timestamp] = await Promise.all([currentSigner(state), serviceTimestamp(state)]);
  const url = URL.createObjectURL(new Blob([signerWorkerSource(script, version)], { type: "text/javascript" }));
  let worker: Worker;
  try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
  return new Promise((resolve, reject) => {
    const finish = (error?: string, value?: string) => {
      clearTimeout(timer); worker.terminate();
      if (error) reject(new Error(error)); else resolve(value!);
    };
    const timer = setTimeout(() => finish("音乐签名计算超时，请重试"), 3000);
    worker.onerror = event => { event.preventDefault(); finish("音乐签名脚本加载失败"); };
    worker.onmessage = ({ data }) => {
      if (typeof data.signature === "string" && /^[A-F0-9]{8}$/.test(data.signature)) finish(undefined, data.signature);
      else finish("音乐签名脚本返回了无效数据");
    };
    worker.postMessage({ input, timestamp });
  });
}

function encodeApiValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, character =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function apiRequest<T>(params: Record<string, string>, parse: (value: unknown) => T, state: RequestState): Promise<T> {
  // 签名和请求必须复用官网编码结果，避免特殊字符和空格的编码差异。
  const encoded = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encodeApiValue(value)]));
  const query = Object.entries(encoded).map(([key, value]) => `${encodeApiValue(key)}=${value}`).join("&");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const s = await signature(encoded.id ?? encoded.name ?? "", state);
      const text = await resource(`/api.php?${query}&s=${s}`, state);
      const data: unknown = JSON.parse(text);
      return parse(data);
    } catch (error) {
      if (error instanceof GDStudioVerificationRequired || error instanceof GDStudioForbidden || attempt) throw error;
      // 网站部署可能使尚未过期的缓存签名器失效。
      state.signer = null; state.serverTime = null;
    }
  }
  throw new Error("音乐服务请求失败");
}

function parseTracks(value: unknown): MusicTrack[] {
  if (!Array.isArray(value)) throw new Error("音乐服务返回了无效的搜索数据");
  const tracks: MusicTrack[] = [];
  const entries: unknown[] = value;
  for (const track of entries) {
    if (!isRecord(track) || (typeof track.id !== "string" && typeof track.id !== "number")) continue;
    const duration = isRecord(track.extra_data) ? track.extra_data.duration : undefined;
    const seconds = typeof duration === "number" || typeof duration === "string" ? Number(duration) : 0;
    const artist = track.artist;
    tracks.push({
      id: String(track.id),
      title: typeof track.name === "string" ? track.name : "未知歌曲",
      artist: isStringArray(artist) ? artist.join(" / ") : typeof artist === "string" ? artist : "未知歌手",
      album: typeof track.album === "string" ? track.album : "未知专辑",
      duration: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 0,
      path: null,
      coverPath: null,
    });
  }
  return tracks;
}

function parsePlayback(value: unknown): { url: string; error?: string } {
  if (!isRecord(value) || typeof value.url !== "string") throw new Error("音乐服务返回了无效的播放数据");
  return { url: value.url, error: typeof value.error === "string" ? value.error : undefined };
}

export async function searchGDStudio(query: string, offset = 0): Promise<MusicTrack[]> {
  query = query.trim();
  if (!query) return [];
  const page = Math.floor(offset / 30) + 1;
  return apiRequest({ types: "search", count: "30", source: "netease", pages: String(page), name: query }, parseTracks, searchState);
}

export function resolveGDStudioPlayUrl(id: string): Promise<string> {
  const cached = playback.get(id);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) return cached.value;
  if (playback.size >= 128) playback.clear();
  const value = resolvePlayUrl(id);
  playback.set(id, { fetchedAt: Date.now(), value });
  void value.catch(() => { if (playback.get(id)?.value === value) playback.delete(id); });
  return value;
}

async function resolvePlayUrl(id: string): Promise<string> {
  const result = await apiRequest({ types: "url", id, source: "netease", br: "320" }, parsePlayback, playbackState);
  if (!result?.url || result.url === "err") throw new Error(result?.error || "该歌曲暂无可用的播放地址，请尝试其他歌曲");
  try {
    const url = new URL(result.url);
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:") throw new Error();
    return url.toString();
  } catch { throw new Error("音乐服务返回了无效的播放地址"); }
}
