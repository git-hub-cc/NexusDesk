import { storedNumber, useGlobalPreference } from "@/hooks/usePersistentState";
import { settingsStorage } from "@/utils/globalSettings";
import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { CircleCheck, Download, FolderOpen, Import, ListMusic, LoaderCircle, LocateFixed, Music2, Pause, Play, Plus, Repeat, Repeat1, Search, Shuffle, SkipBack, SkipForward, Volume2, Volume1, VolumeX, Trash2, X, AlertTriangle, Captions } from "lucide-react";
import { musicApi, type MusicPlaylist, type MusicTrack } from "@/utils/api";
import { GD_MUSIC_ORIGIN, GDStudioVerificationRequired, resolveGDStudioPlayUrl, searchGDStudio } from "@/features/music/utils/gdMusic";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { rememberPlaylistTracks, removePlaylistTrack, resolvePlaylistTracks } from "@/features/music/utils/musicPlaylist";
import { importMedia, importSummary } from "@/features/media/utils/mediaImport";
import { useVirtualList } from "@/hooks/useVirtualList";
import { chorusRange, type MusicChorus } from "@/features/music/utils/musicChorus";
import { parseLyrics, activeLyricIndex } from "@/features/music/utils/musicLyrics";
import { MusicCliError, registerMusicCliPlayer, type PlayerRequest } from "@/features/music/utils/musicCli";
import {
  registerTabAudioSource, tabAudioAvailable, updatePhoneMusic,
  useAndroidTabAudioStore,
  type PhoneMusicTrack,
} from "@/stores/androidTabAudioStore";

type LibraryTab = "online" | "local" | `playlist:${string}`;
const LIBRARY_TAB_KEY = "nexusdesk.music.libraryTab";
const PLAYBACK_MODES = [
  { id: "list", label: "列表循环", Icon: Repeat },
  { id: "single", label: "单曲循环", Icon: Repeat1 },
  { id: "shuffle", label: "随机播放", Icon: Shuffle },
] as const;
const SEARCH_PAGE_SIZE = 30;
const formatTime = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function musicOperationError(reason: unknown, musicTabId: string, fallback = String(reason)): string {
  if (!(reason instanceof GDStudioVerificationRequired)) return fallback;
  const workspace = useWorkspaceStore.getState();
  const musicPane = workspace.leftTabs.some(tab => tab.id === musicTabId) ? "left"
    : workspace.rightTabs.some(tab => tab.id === musicTabId) ? "right" : null;
  if (!musicPane) return reason.message;

  const id = "browser:gd-music-verification";
  const left = workspace.leftTabs.find(tab => tab.id === id);
  const right = workspace.rightTabs.find(tab => tab.id === id);
  const pane = left ? "left" : right ? "right" : musicPane;
  workspace.setFocusedPane(pane);
  workspace.openTab(left ?? right ?? {
    id, path: id, title: "音乐网站验证",
    browser: { root: workspace.rootPath ?? "", url: `${GD_MUSIC_ORIGIN}/`, gdMusicProfile: true },
  }, { pane });
  return `${reason.message} 请在打开的网页中完成验证，然后返回音乐页重试。`;
}

function MusicSearchButton({ term, kind, onSearch, className = "" }: {
  term: string;
  kind: "歌曲" | "歌手" | "专辑";
  onSearch: (term: string) => void;
  className?: string;
}) {
  return <button type="button" className={`music-search-link ${className}`} disabled={!term.trim()}
    title={`点击搜索${kind}“${term}”`} aria-label={`搜索${kind}：${term}`}
    onClick={event => { event.stopPropagation(); onSearch(term); }}
    onKeyDown={event => { event.stopPropagation(); }}>{term}</button>;
}

const musicRowHeight = 60;
const lyricLineHeight = 32;

export function MusicEditor({ active, tabId }: { active: boolean; tabId: string }) {
  useEffect(() => registerTabAudioSource(tabId, "music"), [tabId]);
  const audio = useRef<HTMLAudioElement>(null);
  const mp3Path = useRef<string | null>(null);
  const phoneRevision = useRef(0);
  const phoneTrack = useRef<{ session: string; track: PhoneMusicTrack; position: number } | null>(null);
  const phoneSession = useAndroidTabAudioStore(state => {
    const playback = state.playback;
    return playback?.tabId === tabId && playback.started ? playback.id : null;
  });
  const phoneEvent = useAndroidTabAudioStore(state => state.musicEvent?.session === phoneSession
    ? state.musicEvent : null);
  const playbackRequest = useRef(0);
  const pendingPlaybackRequest = useRef<number | null>(null);
  const pendingChorusStart = useRef<MusicChorus | null>(null);
  const searchGeneration = useRef(0);
  const queueSearchTerm = useRef("");
  const pageRequest = useRef<number | null>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const downloadRequests = useRef(new Set<string>());
  const [coverFailed, setCoverFailed] = useState(false);
  const [onlineCover, setOnlineCover] = useState<{ id: string; url: string } | null>(null);
  const [query, setQuery] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [localSearchTerm, setLocalSearchTerm] = useState("");
  const [pageError, setPageError] = useState("");
  const [tab, updateTab] = useState<LibraryTab>("online");
  const tabSelected = useRef(false);
  const setTab = (next: LibraryTab) => {
    tabSelected.current = true;
    updateTab(next);
    try { settingsStorage.setItem(LIBRARY_TAB_KEY, next); } catch { /* 存储可能不可用。 */ }
  };
  const [results, setResults] = useState<MusicTrack[]>([]);
  const [localTracks, setLocalTracks] = useState<MusicTrack[]>([]);
  const [playlists, setPlaylists] = useState<MusicPlaylist[]>([]);
  const savedPlaylists = useRef<MusicPlaylist[]>([]);
  const [playlistDialogOpen, setPlaylistDialogOpen] = useState(false);
  const [playlistName, setPlaylistName] = useState("");
  const [confirmDialog, setConfirmDialog] = useState<{ kind: "track"; track: MusicTrack } | { kind: "playlist"; playlist: MusicPlaylist } | null>(null);
  const [current, setCurrent] = useState<MusicTrack | null>(null);
  const [selection, setSelection] = useState<{ tab: LibraryTab; id: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [modeIndex, setModeIndex] = useGlobalPreference("nexusdesk.music.playbackMode", value => Math.round(storedNumber(value, 0, 0, PLAYBACK_MODES.length - 1)));
  const playbackMode = PLAYBACK_MODES[modeIndex];
  const ModeIcon = playbackMode.Icon;
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [chorus, setChorus] = useState<MusicChorus | null>(null);
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [lyrics, setLyrics] = useState("");
  const [volume, setVolume] = useGlobalPreference("nexusdesk.music.volume", value => storedNumber(value, 0.75, 0, 1));
  const [muted, setMuted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [searchOffset, setSearchOffset] = useState(0);
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importing, setImporting] = useState(false);
  const importInFlight = useRef(false);
  const [queueTracks, setQueueTracks] = useState<MusicTrack[]>([]);
  const [queueSource, setQueueSource] = useState<LibraryTab>("online");

  const downloadedIds = useMemo(() => new Set(localTracks.map(track => track.id)), [localTracks]);
  const playableQueue = useMemo(
    () => queueSource === "local" ? queueTracks.filter(track => downloadedIds.has(track.id)) : queueTracks,
    [downloadedIds, queueSource, queueTracks],
  );
  const canSkipTrack = Boolean(current && playableQueue.length);
  const selectedPlaylist = tab.startsWith("playlist:") ? playlists.find(item => item.id === tab.slice(9)) : undefined;

  const refreshLocal = async () => {
    try { setLocalTracks(await musicApi.local()); }
    catch (reason) { setError(String(reason)); }
  };

  const importFiles = async () => {
    if (importInFlight.current) return;
    importInFlight.current = true;
    setImporting(true);
    try {
      const result = await importMedia("music");
      if (!result) return;
      setError(""); setNotice("");
      const tracks = await musicApi.local();
      setLocalTracks(tracks);
      setTab("local"); setQuery(""); setLocalSearchTerm("");
      setNotice(importSummary(result));
    } catch (reason) { setError(String(reason)); }
    finally { importInFlight.current = false; setImporting(false); }
  };

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([musicApi.local(), musicApi.playlists()]).then(([tracksResult, playlistsResult]) => {
      if (cancelled) return;
      const tracks = tracksResult.status === "fulfilled" ? tracksResult.value : [];
      const savedLists = playlistsResult.status === "fulfilled" ? playlistsResult.value : [];
      const lists = rememberPlaylistTracks(savedLists, tracks);
      setLocalTracks(tracks);
      setPlaylists(lists);
      savedPlaylists.current = savedLists;
      if (JSON.stringify(lists) !== JSON.stringify(savedLists)) {
        void musicApi.savePlaylists(lists, savedLists).then(() => {
          if (!cancelled && savedPlaylists.current === savedLists) savedPlaylists.current = lists;
        }).catch(reason => { if (!cancelled) setError(String(reason)); });
      }
      for (const result of [tracksResult, playlistsResult]) {
        if (result.status === "rejected") setError(String(result.reason));
      }
      if (tabSelected.current) return;
      let saved: string | null = null;
      try { saved = settingsStorage.getItem(LIBRARY_TAB_KEY); } catch { /* 使用默认视图。 */ }
      const fallback = tracks.length ? "local" : "online";
      updateTab(saved === "local" || saved === "online" ? saved
        : saved?.startsWith("playlist:") && lists.some(playlist => playlist.id === saved.slice(9))
          ? saved as LibraryTab : fallback);
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!audio.current) return;
    audio.current.volume = volume;
  }, [volume]);


  const searchOnline = async (term: string) => {
    const normalizedTerm = term.trim();
    if (!normalizedTerm) return;
    const generation = ++searchGeneration.current;
    pageRequest.current = null;
    setLoadingMore(false); setPageError(""); setSearchTerm(normalizedTerm);
    if (trackListRef.current) trackListRef.current.scrollTop = 0;
    setBusy(true); setError(""); setNotice("");
    setLoadingMore(false);
    setResults([]); setSearchOffset(0); setHasMore(false);
    try {
      const page = await searchGDStudio(normalizedTerm, 0);
      if (generation !== searchGeneration.current) return;
      setResults(page); setSearchOffset(page.length); setHasMore(page.length === SEARCH_PAGE_SIZE);
    }
    catch (reason) { if (generation === searchGeneration.current) { setError(musicOperationError(reason, tabId)); setResults([]); } }
    finally { if (generation === searchGeneration.current) setBusy(false); }
  };

  const search = async (event: React.FormEvent) => {
    event.preventDefault();
    const term = query.trim();
    if (tab === "local") {
      setLocalSearchTerm(term);
      setError(""); setNotice("");
      if (trackListRef.current) trackListRef.current.scrollTop = 0;
      return;
    }
    await searchOnline(term);
  };

  const loadMore = useCallback(async () => {
    if (!active || tab !== "online" || busy || pageRequest.current !== null || !hasMore || !searchTerm) return;
    const generation = searchGeneration.current;
    pageRequest.current = generation;
    setLoadingMore(true); setPageError("");
    try {
      const page = await searchGDStudio(searchTerm, searchOffset);
      if (generation !== searchGeneration.current) return;
      const ids = new Set(results.map(track => track.id));
      const additions = page.filter(track => { if (ids.has(track.id)) return false; ids.add(track.id); return true; });
      setResults(previous => [...previous, ...additions]);
      if (queueSource === "online" && queueSearchTerm.current === searchTerm) setQueueTracks(previous => previous.length ? [...previous, ...additions.filter(track => !previous.some(item => item.id === track.id))] : previous);
      setSearchOffset(offset => offset + page.length);
      setHasMore(page.length === SEARCH_PAGE_SIZE && additions.length > 0);
    } catch (reason) { if (generation === searchGeneration.current) setPageError(musicOperationError(reason, tabId)); }
    finally { if (generation === searchGeneration.current) { pageRequest.current = null; setLoadingMore(false); } }
  }, [active, tab, busy, hasMore, searchTerm, searchOffset, results, queueSource, tabId]);

  useEffect(() => {
    if (!active || tab !== "online" || busy || loadingMore || !hasMore || pageError) return;
    const target = loadMoreRef.current;
    if (!target) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void loadMore();
    }, { root: trackListRef.current, rootMargin: "0px 0px 240px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [active, tab, busy, loadingMore, hasMore, pageError, loadMore]);

  useEffect(() => { setCoverFailed(false); }, [current?.id, current?.coverPath]);
  const coverId = current?.id;
  const coverPath = current?.coverPath;
  useEffect(() => {
    if (!coverId || coverPath || !/^\d+$/.test(coverId)) return;
    let cancelled = false;
    void musicApi.coverUrl(coverId).then(url => {
      if (!cancelled && url) { setOnlineCover({ id: coverId, url }); setCoverFailed(false); }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [coverId, coverPath]);
  useEffect(() => () => { playbackRequest.current++; }, []);
  const trackListRef = useRef<HTMLDivElement>(null);

  const sendPhoneTrack = useCallback((session: string, track: PhoneMusicTrack | null) => {
    const revision = ++phoneRevision.current;
    void updatePhoneMusic(session, revision, track).catch(reason => {
      const playback = useAndroidTabAudioStore.getState().playback;
      if (playback?.id === session && playback.status !== "stopping" &&
          revision === phoneRevision.current) setError(String(reason));
    });
  }, []);

  const startPhoneTrack = useCallback((session: string, path: string, time: number, shouldPlay: boolean) => {
    const track = {
      path, generation: phoneRevision.current + 1, seek: 0,
      positionMs: Math.round(time * 1000), playing: shouldPlay,
      looping: playbackMode.id === "single", volume,
    };
    phoneTrack.current = { session, track, position: time };
    audio.current?.pause();
    audio.current?.removeAttribute("src");
    audio.current?.load();
    setPlaying(shouldPlay);
    sendPhoneTrack(session, track);
  }, [playbackMode.id, sendPhoneTrack, volume]);

  useEffect(() => {
    const player = audio.current;
    if (!player) return;
    const previous = phoneTrack.current;
    if (previous && previous.session !== phoneSession) {
      phoneTrack.current = null;
      player.crossOrigin = "anonymous";
      player.src = convertFileSrc(previous.track.path);
      player.currentTime = previous.position;
      if (previous.track.playing) {
        void player.play().catch(() => {
          if (!phoneTrack.current) { setPlaying(false); setError("无法在电脑上继续播放当前歌曲"); }
        });
      }
    }
    if (phoneSession && mp3Path.current && !phoneTrack.current && player.getAttribute("src")) {
      startPhoneTrack(phoneSession, mp3Path.current, player.currentTime, !player.paused);
    }
  }, [phoneSession, startPhoneTrack]);

  useEffect(() => {
    const phone = phoneTrack.current;
    if (!phone || phone.session !== phoneSession ||
        (phone.track.volume === volume && phone.track.looping === (playbackMode.id === "single"))) return;
    phone.track = { ...phone.track, volume, looping: playbackMode.id === "single" };
    sendPhoneTrack(phone.session, phone.track);
  }, [phoneSession, playbackMode.id, sendPhoneTrack, volume]);

  const playTrack = async (track: MusicTrack, queue: MusicTrack[], source: LibraryTab = tab, start = true) => {
    const player = audio.current;
    if (!player) return;
    const request = ++playbackRequest.current;
    const saved = track.path ? track : localTracks.find(item => item.id === track.id);
    mp3Path.current = saved?.path && /\.mp3$/i.test(saved.path) ? saved.path : null;
    const playback = useAndroidTabAudioStore.getState().playback;
    const session = playback?.tabId === tabId && playback.started && playback.status !== "stopping"
      ? playback.id : null;
    if (phoneTrack.current && (!mp3Path.current || !session)) {
      sendPhoneTrack(phoneTrack.current.session, null);
      phoneTrack.current = null;
    }
    pendingChorusStart.current = null;
    setChorus(null);
    player.pause();
    player.removeAttribute("src");
    player.load();
    setQueueTracks(queue);
    setQueueSource(source);
    if (queue !== queueTracks) queueSearchTerm.current = searchTerm;
    setCurrent(track);
    setLyrics("");
    setSelection(null);
    setPosition(0); setDuration(track.duration / 1000 || 0);
    if (session && mp3Path.current) {
      setCurrent({ ...track, ...saved });
      startPhoneTrack(session, mp3Path.current, 0, start);
      setError("");
      return;
    }
    pendingPlaybackRequest.current = request;
    try {
      const [playUrl, nextChorus] = await Promise.all([
        saved?.path ? Promise.resolve(convertFileSrc(saved.path)) : resolveGDStudioPlayUrl(track.id),
        saved?.path || source === "local" ? Promise.resolve(null) : musicApi.chorus(track.id),
      ]);
      if (request !== playbackRequest.current) return;
      const playback = useAndroidTabAudioStore.getState().playback;
      if (mp3Path.current && playback?.tabId === tabId && playback.started &&
          playback.status !== "stopping") {
        setCurrent({ ...track, ...saved });
        startPhoneTrack(playback.id, mp3Path.current, 0, start);
        setError("");
        return;
      }
      if (saved?.path) setCurrent({ ...track, ...saved });
      setChorus(nextChorus);
      // 等实际时长加载后再定位，避免试听音源的时长小于副歌起点。
      pendingChorusStart.current = source === "online" ? nextChorus : null;
      player.crossOrigin = tabAudioAvailable ? "anonymous" : null;
      player.src = playUrl;
      if (!start) {
        setPlaying(false);
        setError("");
        return;
      }
      try {
        await player.play();
      } catch (reason) {
        if (request !== playbackRequest.current || !tabAudioAvailable || saved?.path ||
            player.error?.code !== MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) throw reason;
        // 在线音源未开放跨域读取时，仍允许在电脑上直接播放。
        player.crossOrigin = null;
        player.src = playUrl;
        await player.play();
      }
      if (request === playbackRequest.current && !phoneTrack.current) { setPlaying(true); setError(""); }
    } catch (reason) {
      if (request === playbackRequest.current && !phoneTrack.current) {
        setPlaying(false);
        setError(musicOperationError(reason, tabId, reason instanceof Error ? reason.message : "播放失败，请检查网络或尝试其他歌曲"));
      }
    } finally {
      if (pendingPlaybackRequest.current === request) pendingPlaybackRequest.current = null;
    }
  };

  const handleLoadedMetadata = (event: React.SyntheticEvent<HTMLAudioElement>) => {
    const player = event.currentTarget;
    const range = chorusRange(pendingChorusStart.current, player.duration);
    pendingChorusStart.current = null;
    if (range) { player.currentTime = range.start; setPosition(range.start); }
  };

  const seekTo = (next: number) => {
    pendingChorusStart.current = null;
    setPosition(next);
    const phone = phoneTrack.current;
    if (phone) {
      phone.position = next;
      phone.track = { ...phone.track, seek: phone.track.seek + 1, positionMs: Math.round(next * 1000) };
      sendPhoneTrack(phone.session, phone.track);
      return;
    }
    if (audio.current) audio.current.currentTime = next;
  };

  const handleProgressPointerUp = (event: React.PointerEvent<HTMLInputElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    const range = chorusRange(chorus, duration);
    if (!range) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 8) return;
    // 以屏幕像素判断附近范围，保持不同曲长和窗口宽度下的点击手感一致。
    const startX = bounds.left + 4 + (bounds.width - 8) * range.start / duration;
    if (Math.abs(event.clientX - startX) <= 12) seekTo(range.start);
  };

  const togglePlayback = async () => {
    if (!audio.current || !current) return;
    const phone = phoneTrack.current;
    if (phone) {
      phone.track = { ...phone.track, playing: !phone.track.playing };
      setPlaying(phone.track.playing);
      sendPhoneTrack(phone.session, phone.track);
      return;
    }
    if (pendingPlaybackRequest.current === playbackRequest.current) return;
    if (!audio.current.getAttribute("src")) {
      await playTrack(current, queueTracks, queueSource);
      return;
    }
    if (audio.current.paused) {
      try { await audio.current.play(); setPlaying(true); }
      catch { setError("无法播放当前歌曲"); }
    } else { audio.current.pause(); setPlaying(false); }
  };

  const searchByKeyword = (keyword: string) => {
    const term = keyword.trim();
    if (!term) return;
    setTab("online");
    setQuery(term);
    void searchOnline(term);
  };

  const playNext = (direction: -1 | 1) => {
    if (!queueTracks.length || !current) return;
    if (!playableQueue.length) { setPlaying(false); return; }
    const index = playableQueue.findIndex(track => track.id === current.id);
    const candidates = playableQueue.filter(track => track.id !== current.id);
    const next = playbackMode.id === "shuffle" && candidates.length
      ? candidates[Math.floor(Math.random() * candidates.length)]
      : playableQueue[(Math.max(index, 0) + direction + playableQueue.length) % playableQueue.length];
    if (next) void playTrack(next, queueTracks, queueSource);
  };

  const cliBusy = useRef(false);
  const handleCli = useEffectEvent(async (request: PlayerRequest) => {
    const player = audio.current;
    if (!player) throw new MusicCliError("SESSION_CLOSED", "播放器已关闭");
    if (cliBusy.current) throw new MusicCliError("CONFLICT", "播放器正在处理另一个命令");
    cliBusy.current = true;
    try {
      let media = current;
      let source: LibraryTab = queueSource;
      let queue = queueTracks;
      let next: MusicTrack | undefined;
      if (request.trackId || request.playlistId || request.step) {
        const tracks = await musicApi.local();
        setLocalTracks(tracks);
        if (request.step) {
          queue = queueTracks.flatMap(track => tracks.find(item => item.id === track.id) ?? []);
          if (!media || !queue.length) throw new MusicCliError("NOT_FOUND", "播放队列没有可用的本地曲目");
          const index = queue.findIndex(track => track.id === media?.id);
          const direction = request.step === "next" ? 1 : -1;
          const alternatives = queue.filter(track => track.id !== media?.id);
          next = playbackMode.id === "shuffle" && alternatives.length
            ? alternatives[Math.floor(Math.random() * alternatives.length)]
            : queue[(Math.max(index, 0) + direction + queue.length) % queue.length];
        } else {
          source = request.playlistId ? `playlist:${request.playlistId}`
            : request.source === "local" || request.source === "online" ? request.source : queueSource;
          if (source.startsWith("playlist:")) {
            const lists = await musicApi.playlists();
            const list = lists.find(item => item.id === source.slice(9));
            if (!list) throw new MusicCliError("NOT_FOUND", "找不到歌单");
            queue = list.trackIds.flatMap(id => tracks.find(track => track.id === id) ?? []);
          } else if (source === "local") {
            queue = tracks;
          } else {
            const saved = tracks.find(track => track.id === request.trackId);
            if (!saved) throw new MusicCliError("FORBIDDEN", "请先将有权使用的曲目导入曲库");
            queue = [saved];
          }
          next = request.trackId ? queue.find(track => track.id === request.trackId) : queue[0];
        }
        if (!next) throw new MusicCliError("NOT_FOUND", "队列中没有指定的本地曲目");
        media = next;
      }
      const shouldPlay = request.playing ?? (next ? true : undefined);
      if ((request.positionMs !== undefined || shouldPlay === true) && !media) {
        throw new MusicCliError("NOT_FOUND", "请先选择曲目");
      }
      if (shouldPlay && !media?.path) throw new MusicCliError("FORBIDDEN", "CLI 仅能播放已保存的本地曲目");
      if (next) await playTrack(next, queue, source, false);
      if (shouldPlay && !next) {
        setQueueTracks(queue.filter(track => track.path));
      }
      if (request.positionMs !== undefined) {
        const seconds = request.positionMs / 1000;
        seekTo(Number.isFinite(player.duration) ? Math.min(seconds, player.duration) : seconds);
      }
      if (request.volume !== undefined) {
        player.volume = request.volume;
        setVolume(request.volume);
      }
      if (request.muted !== undefined) {
        player.muted = request.muted;
        setMuted(request.muted);
      }
      if (request.mode) setModeIndex(PLAYBACK_MODES.findIndex(mode => mode.id === request.mode));
      const phone = phoneTrack.current;
      if (shouldPlay !== undefined) {
        if (phone) {
          phone.track = { ...phone.track, playing: shouldPlay };
          sendPhoneTrack(phone.session, phone.track);
        } else if (shouldPlay) {
          await player.play();
        } else {
          player.pause();
        }
        setPlaying(shouldPlay);
      }
      return {
        tabId, mediaId: media?.id, playing: phone?.track.playing ?? !player.paused,
        positionMs: phone?.track.positionMs ?? Math.round(player.currentTime * 1000),
        durationMs: Number.isFinite(player.duration) ? Math.round(player.duration * 1000) : media?.duration,
        volume: player.volume, muted: player.muted, mode: request.mode ?? playbackMode.id,
      };
    } finally {
      cliBusy.current = false;
    }
  });
  useEffect(() => registerMusicCliPlayer(tabId, request => handleCli(request)), [tabId]);
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const subscribed = listen("nexusdesk-cli-music-changed", () => {
      void Promise.all([musicApi.local(), musicApi.playlists()]).then(([tracks, lists]) => {
        if (disposed) return;
        setLocalTracks(tracks);
        savedPlaylists.current = lists;
        setPlaylists(rememberPlaylistTracks(lists, tracks));
      }).catch(reason => { if (!disposed) setError(String(reason)); });
    });
    void subscribed.catch(console.error);
    return () => {
      disposed = true;
      void subscribed.then(unlisten => unlisten()).catch(console.error);
    };
  }, []);


  const handledPhoneEvent = useRef<typeof phoneEvent>(null);
  const handlePhoneEvent = useEffectEvent((event: typeof phoneEvent) => {
    const phone = phoneTrack.current;
    if (!phone || !event || event === handledPhoneEvent.current ||
        phone.session !== event.session || phone.track.generation !== event.generation ||
        phone.track.seek !== event.seek) return;
    handledPhoneEvent.current = event;
    phone.position = event.position;
    setPosition(event.position);
    setDuration(event.duration);
    if (event.ended) {
      phone.track = { ...phone.track, playing: false };
      setPlaying(false);
      playNext(1);
    }
  });
  useEffect(() => { handlePhoneEvent(phoneEvent); }, [phoneEvent]);

  const persistPlaylists = async (next: MusicPlaylist[]) => {
    const remembered = rememberPlaylistTracks(next, localTracks);
    const expected = savedPlaylists.current;
    try {
      await musicApi.savePlaylists(remembered, expected);
    } catch (reason) {
      if (String(reason).startsWith("CONFLICT:")) {
        const latest = await musicApi.playlists();
        savedPlaylists.current = latest;
        setPlaylists(rememberPlaylistTracks(latest, localTracks));
      }
      throw reason;
    }
    savedPlaylists.current = remembered;
    setPlaylists(remembered);
  };
  const createPlaylist = async () => {
    const name = playlistName.trim();
    if (!name) return;
    const playlist = { id: crypto.randomUUID(), name, trackIds: [] };
    try { await persistPlaylists([...playlists, playlist]); setTab(`playlist:${playlist.id}`); setQuery(""); setPlaylistName(""); setPlaylistDialogOpen(false); }
    catch (reason) { setError(String(reason)); }
  };
  const addToPlaylist = async (track: MusicTrack, playlist: MusicPlaylist) => {
    if (playlist.trackIds.includes(track.id)) return;
    try { await persistPlaylists(playlists.map(item => item.id === playlist.id ? { ...item, trackIds: [...item.trackIds, track.id] } : item)); setNotice(`已加入歌单：${playlist.name}`); }
    catch (reason) { setError(String(reason)); }
  };
  const removeFromPlaylist = async (track: MusicTrack, playlist: MusicPlaylist) => {
    try {
      await persistPlaylists(playlists.map(item => item.id === playlist.id
        ? removePlaylistTrack(item, track.id) : item));
      setNotice(`已从歌单“${playlist.name}”移除：${track.title}`);
    } catch (reason) { setError(String(reason)); }
  };
  const removeTrack = async (track: MusicTrack) => {
    try {
      if (playlists.some(playlist => playlist.trackIds.includes(track.id))) await persistPlaylists(playlists);
      await musicApi.deleteLocal(track.id);
      await refreshLocal();
      if (current?.id === track.id) {
        playbackRequest.current++;
        mp3Path.current = null;
        if (phoneTrack.current) {
          sendPhoneTrack(phoneTrack.current.session, null);
          phoneTrack.current = null;
        }
        pendingChorusStart.current = null;
        setChorus(null);
        audio.current?.pause();
        audio.current?.removeAttribute("src");
        setCurrent(null);
        setPlaying(false);
      }
      setNotice(`已删除：${track.title}`);
    } catch (reason) { setError(String(reason)); }
  };
  const removePlaylist = async (playlist: MusicPlaylist) => {
    try {
      await persistPlaylists(playlists.filter(item => item.id !== playlist.id));
      if (tab === `playlist:${playlist.id}`) setTab("local");
    } catch (reason) { setError(String(reason)); }
  };

  const download = async (track: MusicTrack) => {
    if (downloadRequests.current.has(track.id) || downloadedIds.has(track.id)) return;
    downloadRequests.current.add(track.id);
    setDownloading(new Set(downloadRequests.current)); setError(""); setNotice("");
    try {
      const saved = await musicApi.download(track);
      await refreshLocal();
      setCurrent(value => value?.id === saved.id ? { ...value, ...saved } : value);
      setNotice(`已保存到本地曲库：${saved.title}`);
    } catch (reason) { setError(musicOperationError(reason, tabId)); }
    finally { downloadRequests.current.delete(track.id); setDownloading(new Set(downloadRequests.current)); }
  };

  const filteredLocalTracks = useMemo(() => {
    const term = localSearchTerm.toLocaleLowerCase();
    return term ? localTracks.filter(track => [track.title, track.artist, track.album].some(value => value.toLocaleLowerCase().includes(term))) : localTracks;
  }, [localTracks, localSearchTerm]);
  const playlistTracks = useMemo(() => {
    return selectedPlaylist ? resolvePlaylistTracks(selectedPlaylist, localTracks) : [];
  }, [selectedPlaylist, localTracks]);
  const visibleTracks = tab === "online" ? results : tab === "local" ? filteredLocalTracks : playlistTracks;
  const trackWindow = useVirtualList(trackListRef, visibleTracks.length, musicRowHeight, active, `${tab}:${tab === "local" ? localSearchTerm : searchTerm}`);
  const searching = tab === "online" && busy;
  const currentTrackIndex = searching ? -1 : visibleTracks.findIndex(track => track.id === current?.id);
  const pendingLocalLocate = useRef<string | null>(null);
  const { scrollToIndex } = trackWindow;
  useLayoutEffect(() => {
    const trackId = pendingLocalLocate.current;
    if (tab !== "local" || !trackId) return;
    pendingLocalLocate.current = null;
    scrollToIndex(filteredLocalTracks.findIndex(track => track.id === trackId));
  }, [tab, filteredLocalTracks, scrollToIndex]);

  const locateCurrentTrack = () => {
    if (!current) return;
    if (currentTrackIndex >= 0) {
      setSelection({ tab, id: current.id });
      scrollToIndex(currentTrackIndex);
    } else if (downloadedIds.has(current.id)) {
      pendingLocalLocate.current = current.id;
      setTab("local");
      setQuery("");
      setLocalSearchTerm("");
      setSelection({ tab: "local", id: current.id });
    }
  };
  const selectedTrack = visibleTracks.find(track => selection?.tab === tab && track.id === selection.id)
    ?? visibleTracks.find(track => track.id === current?.id);
  const coverSource = current?.coverPath ? convertFileSrc(current.coverPath) : onlineCover?.id === current?.id ? onlineCover?.url : undefined;
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < .5 ? Volume1 : Volume2;
  const progressPercent = duration ? Math.min(100, position / duration * 100) : 0;
  const highlightedChorus = chorusRange(chorus, duration);
  const chorusLabel = highlightedChorus ? `副歌 ${formatTime(highlightedChorus.start)}–${formatTime(highlightedChorus.end)}` : undefined;

  const lyricTrackId = current?.id;
  const lyricLines = useMemo(() => parseLyrics(lyrics), [lyrics]);
  const lyricIndex = activeLyricIndex(lyricLines, position);
  const lyricViewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!lyricsOpen) return;
    setLyrics("");
    if (!lyricTrackId || !/^\d+$/.test(lyricTrackId)) {
      setLyrics(lyricTrackId ? "本地歌曲暂无在线歌词" : "选择歌曲后查看歌词");
      return;
    }
    let cancelled = false;
    void musicApi.lyric(lyricTrackId).then(value => { if (!cancelled) setLyrics(value?.trim() || "暂无歌词"); })
      .catch(() => { if (!cancelled) setLyrics("歌词暂不可用"); });
    return () => { cancelled = true; };
  }, [lyricsOpen, lyricTrackId]);

  useEffect(() => {
    const viewport = lyricViewport.current;
    if (!viewport) return;
    // 仅滚动歌词容器，避免连带移动外层曲库或整个页面。
    viewport.scrollTo({ top: Math.max(0, lyricIndex) * lyricLineHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [lyricsOpen, lyricIndex, lyricLines]);

  useEffect(() => {
    if (!active || playlistDialogOpen || confirmDialog || searching) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="menu"], [role="menuitem"]')) return;
      if (target?.closest(".music-search-link")) return;
      if (target?.closest("button, a, [role=button]") && !target.closest(".music-track-index, .music-track-main")) return;
      const playable = visibleTracks.filter(track => !tab.startsWith("playlist:") || downloadedIds.has(track.id));
      if (!playable.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") {
        if (event.repeat) return;
        const track = playable.find(item => item.id === selectedTrack?.id) ?? playable[0];
        setSelection({ tab, id: track.id });
        if (track.id === current?.id) void togglePlayback();
        else void playTrack(track, visibleTracks, tab === "online" ? "online" : "local");
        return;
      }
      const index = playable.findIndex(track => track.id === selectedTrack?.id);
      const nextIndex = index < 0 ? (event.key === "ArrowDown" ? 0 : playable.length - 1)
        : Math.max(0, Math.min(playable.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      const track = playable[nextIndex];
      setSelection({ tab, id: track.id });
      trackListRef.current?.focus({ preventScroll: true });
      trackWindow.scrollToIndex(visibleTracks.indexOf(track));
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  return <div className={`music-page absolute inset-0 flex flex-col bg-ide-bg text-ide-text-primary ${active ? "" : "hidden"}`}>
    <audio ref={audio} data-android-tab-audio="music" loop={playbackMode.id === "single"} onLoadedMetadata={handleLoadedMetadata} onTimeUpdate={event => { if (!phoneTrack.current) setPosition(event.currentTarget.currentTime); }} onDurationChange={event => { if (!phoneTrack.current) setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0); }} onPlay={() => { if (!phoneTrack.current) setPlaying(true); }} onPause={() => { if (!phoneTrack.current) setPlaying(false); }} onEnded={() => { if (!phoneTrack.current) playNext(1); }} onError={() => { if (!phoneTrack.current && current && audio.current?.src) { setPlaying(false); setError(`歌曲“${current.title}”加载失败，播放地址可能已失效或当前浏览器无法访问该音源`); } }} />
    <div className="music-search-row flex shrink-0 items-center gap-3 px-5 py-4">
      <form onSubmit={search} className="music-search-form ide-control-shell min-w-0 flex-1">
        <Search size={14} className="shrink-0 text-ide-text-muted" />
        <input value={query} onChange={event => { setQuery(event.target.value); if (tab === "local" && !event.target.value.trim()) setLocalSearchTerm(""); }} placeholder={tab === "local" ? "搜索本地歌曲、歌手或专辑" : "搜索歌曲、歌手或专辑"} aria-label={tab === "local" ? "搜索本地歌曲" : "搜索在线歌曲"} />
        <button className="ide-button ide-button-secondary" type="submit" disabled={searching || (tab === "online" && !query.trim())}>{searching ? <LoaderCircle size={14} className="animate-spin" /> : <Search size={14} />}<span>搜索</span></button>
      </form>
    </div>

    <div className="music-body flex min-h-0 flex-1">
      <aside className="music-sidebar shrink-0 border-r border-ide-panel-border px-3 py-3">
        <div className="music-section-label px-2">曲库</div>
        <button type="button" className={`music-nav-item ${tab === "online" ? "is-active" : ""}`} onClick={() => setTab("online")}><Search size={14} /><span>在线搜索</span></button>
        <button type="button" className={`music-nav-item ${tab === "local" ? "is-active" : ""}`} onClick={() => setTab("local")}><ListMusic size={14} /><span>本地音乐</span><span className="music-count">{localTracks.length}</span></button>
        <div className="music-section-label pl-2 mt-5 flex items-center justify-between">歌单 <button type="button" title="新建歌单" aria-label="新建歌单" className="px-2 py-1 ml-auto shrink-0 hover:bg-ide-hover rounded-sm flex items-center justify-center" onClick={() => setPlaylistDialogOpen(true)}><Plus size={14} /></button></div>
        {playlists.map(playlist => <ContextMenu.Root key={playlist.id}><ContextMenu.Trigger asChild><button type="button" className={`music-nav-item ${tab === `playlist:${playlist.id}` ? "is-active" : ""}`} onClick={() => { setTab(`playlist:${playlist.id}`); setQuery(""); }}><ListMusic size={14} /><span className="truncate">{playlist.name}</span><span className="music-count">{playlist.trackIds.length}</span></button></ContextMenu.Trigger><ContextMenu.Portal><ContextMenu.Content data-panel-menu className="ide-menu music-context-menu"><ContextMenu.Item className="music-context-item is-danger" onSelect={() => setConfirmDialog({ kind: "playlist", playlist })}><Trash2 size={14} />删除歌单</ContextMenu.Item></ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>)}
      </aside>

      <section className="music-results flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="music-list-heading flex shrink-0 items-center justify-between gap-2 border-b border-ide-panel-border px-5">
          <div className="min-w-0">
            <h2 className="truncate" title={selectedPlaylist?.name}>{selectedPlaylist?.name ?? (tab === "online" ? "在线搜索" : "本地曲库")}</h2>
            {tab !== "online" && <p>{selectedPlaylist ? `${playlistTracks.length} 首歌曲` : localSearchTerm ? `找到 ${filteredLocalTracks.length} 首歌曲，共 ${localTracks.length} 首本地歌曲` : `${localTracks.length} 首本地歌曲`}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {current && (currentTrackIndex >= 0 || downloadedIds.has(current.id)) && (
              <button type="button" className="music-icon-button" title="定位当前歌曲" aria-label="定位当前歌曲" onClick={locateCurrentTrack}>
                <LocateFixed size={14} />
              </button>
            )}
            <button type="button" className="music-icon-button" disabled={importing} onClick={() => void importFiles()}
              aria-label={importing ? "正在导入音乐" : "导入音乐"}
              title={importing ? "正在导入音乐" : "导入音乐（自动匹配同名专辑封面）"}>
              {importing ? <LoaderCircle size={14} className="animate-spin" /> : <Import size={14} />}
            </button>
          </div>
        </div>
        <div className={`music-track-header ${tab === "local" ? "has-local-actions" : ""}`}>
          <span>#</span>
          <span>歌曲</span>
          <span className="music-album-col">专辑</span>
          <span>时长</span>
          <span>操作</span>
        </div>
        {error && <div role="alert" className="music-message is-error">{error}</div>}
        {notice && <div role="status" className="music-message">{notice}</div>}
        <div ref={trackListRef} tabIndex={0} aria-label="歌曲列表（上下键选择，回车播放或暂停）" className="music-track-list min-h-0 flex-1 overflow-y-auto" style={{ "--music-row-height": `${musicRowHeight}px` } as React.CSSProperties} onScroll={event => {
          const element = event.currentTarget;
          if (!pageError && element.scrollHeight - element.scrollTop - element.clientHeight < 240) void loadMore();
        }}>
          {searching && <div className="music-empty"><LoaderCircle size={14} className="animate-spin" /><span>正在搜索…</span></div>}
          {!searching && <div className="media-virtual-list" style={{ height: trackWindow.totalHeight }}>
          {visibleTracks.slice(trackWindow.start, trackWindow.end).map((track, offset) => {
            const index = trackWindow.start + offset;
            const isCurrent = current?.id === track.id;
            const isLocal = tab === "local";
            const isDownloaded = downloadedIds.has(track.id);
            const isDownloading = downloading.has(track.id);
            const downloadLabel = isDownloaded ? "已下载" : isDownloading ? "正在下载" : "下载歌曲";
            const missing = tab.startsWith("playlist:") && !isDownloaded;
            return <div key={`${track.id}-${index}`} className="media-virtual-row" style={{ transform: `translateY(${index * musicRowHeight}px)` }}><ContextMenu.Root>
            <ContextMenu.Trigger asChild><div className={`music-track-row ${isLocal ? "has-local-actions" : ""} ${isCurrent ? "is-current" : ""} ${isCurrent && playing ? "is-playing" : ""} ${selectedTrack?.id === track.id ? "is-selected" : ""} ${missing ? "is-missing" : ""}`} onClick={event => {
              if (missing || (event.target as Element).closest(".music-row-action")) return;
              setSelection({ tab, id: track.id });
              trackListRef.current?.focus({ preventScroll: true });
              if (isCurrent) void togglePlayback();
              else void playTrack(track, visibleTracks, tab === "online" ? "online" : "local");
            }}>
              <span className="music-track-index" aria-hidden="true">{isCurrent ? <span className={`music-playing-bars ${playing ? "" : "is-paused"}`}><i /><i /><i /></span> : <><span>{String(index + 1).padStart(2, "0")}</span><Play size={14} /></>}</span>
              <div className="music-track-main"><span className="music-row-cover">{track.coverPath ? <img src={convertFileSrc(track.coverPath)} alt="" /> : <Music2 size={14} />}</span><span className="music-row-copy"><strong><MusicSearchButton term={track.title} kind="歌曲" onSearch={searchByKeyword} /></strong><span>{missing ? "本地文件已删除" : <MusicSearchButton term={track.artist} kind="歌手" onSearch={searchByKeyword} />}</span></span></div>
              <MusicSearchButton className="music-track-album music-album-col" term={track.album} kind="专辑" onSearch={searchByKeyword} />
              <span className="music-track-duration">{track.duration ? formatTime(track.duration / 1000) : "--:--"}</span>
              {isLocal ? <div className="music-row-actions"><button type="button" title="打开所在目录并选中音频文件" aria-label={`打开 ${track.title} 所在目录并选中音频文件`} className="music-row-action" disabled={!track.path} onClick={() => { if (track.path) void revealItemInDir(track.path).catch(reason => setError(String(reason))); }}><FolderOpen size={14} /></button><button type="button" title="删除歌曲" aria-label="删除歌曲" className="music-row-action" onClick={() => setConfirmDialog({ kind: "track", track })}><Trash2 size={14} /></button></div> : tab.startsWith("playlist:") ? <span className="music-local-mark">{missing ? "已删除" : "本地"}</span> : (
                <button
                  type="button"
                  title={downloadLabel}
                  aria-label={downloadLabel}
                  className={`music-row-action ${isDownloaded ? "is-done" : isDownloading ? "is-downloading" : ""}`}
                  disabled={isDownloading || isDownloaded}
                  onClick={() => void download(track)}
                >
                  {isDownloaded ? <CircleCheck size={14} /> : isDownloading ? <LoaderCircle size={14} className="animate-spin" /> : <Download size={14} />}
                </button>
              )}
            </div></ContextMenu.Trigger>
            {(selectedPlaylist || (downloadedIds.has(track.id) && playlists.length > 0)) && <ContextMenu.Portal><ContextMenu.Content data-panel-menu className="ide-menu music-context-menu" sideOffset={4}>
              {downloadedIds.has(track.id) && playlists.length > 0 && <><div className="music-context-label">加入歌单</div>{playlists.map(playlist => <ContextMenu.Item key={playlist.id} className="music-context-item" disabled={playlist.trackIds.includes(track.id)} onSelect={() => void addToPlaylist(track, playlist)}>{playlist.name}{playlist.trackIds.includes(track.id) ? "（已添加）" : ""}</ContextMenu.Item>)}{selectedPlaylist && <ContextMenu.Separator className="music-context-separator" />}</>}
              {selectedPlaylist && <ContextMenu.Item className="music-context-item" onSelect={() => void removeFromPlaylist(track, selectedPlaylist)}><X size={14} />{missing ? "删除记录" : "从歌单移除"}</ContextMenu.Item>}
            </ContextMenu.Content></ContextMenu.Portal>}
            </ContextMenu.Root></div>;
          })}</div>}
          {tab === "online" && hasMore && <div ref={loadMoreRef} className="min-h-px" />}
          {tab === "online" && pageError && <div role="alert" className="music-message is-error">{pageError} <button type="button" className="music-text-button ide-button ide-button-secondary" onClick={() => void loadMore()}>重试加载</button></div>}
          {tab === "online" && !busy && results.length > 0 && !hasMore && <div className="music-load-more">已加载全部歌曲</div>}
          {tab === "online" && loadingMore && <div className="music-load-more"><LoaderCircle size={14} className="animate-spin" />正在加载更多歌曲</div>}
          {!searching && !visibleTracks.length && <div className="music-empty"><Music2 size={25} /><strong>{tab === "online" ? "搜索你想听的歌曲" : localSearchTerm ? "没有找到匹配的本地歌曲" : "本地曲库还是空的"}</strong><span>{tab === "online" ? "在线找到歌曲后，可以下载并保存到本机" : localSearchTerm ? "尝试其他关键词，或清空搜索查看全部本地歌曲" : "点击「导入音乐」添加文件，自动匹配源目录中的同名图片作为专辑封面"}</span></div>}
        </div>
      </section>
    </div>

    <Dialog.Root open={playlistDialogOpen} onOpenChange={setPlaylistDialogOpen}>
      <DialogShell onOpenAutoFocus={event => { event.preventDefault(); document.getElementById("music-playlist-name")?.focus(); }}>
        <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3"><Dialog.Title className="font-medium">新建歌单</Dialog.Title><Dialog.Close aria-label="关闭" className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close></header>
        <form className="flex flex-col gap-3 p-4" onSubmit={event => { event.preventDefault(); void createPlaylist(); }}><Dialog.Description className="text-ui-sm/4 text-ide-text-secondary">创建一个歌单来整理本地歌曲。</Dialog.Description><label htmlFor="music-playlist-name" className="text-ui-sm/4">歌单名称</label><input id="music-playlist-name" value={playlistName} onChange={event => setPlaylistName(event.target.value)} maxLength={60} autoComplete="off" className="w-full ide-control rounded-sm px-3 py-2" /><footer className="mt-2 flex justify-end gap-2"><Dialog.Close data-dialog-action="cancel" className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="submit" data-dialog-action="create" disabled={!playlistName.trim()} className="rounded-sm ide-button ide-button-primary px-4 py-1.5">创建</button></footer></form>
      </DialogShell>
    </Dialog.Root>
    <Dialog.Root open={!!confirmDialog} onOpenChange={open => { if (!open) setConfirmDialog(null); }}>
      <DialogShell purpose="confirmation" defaultAction="delete">
        <header className="flex items-center gap-3 px-5 pt-5"><span className="delete-confirm-icon"><AlertTriangle size={20} /></span><Dialog.Title className="flex-1 font-medium text-ui-heading">{confirmDialog?.kind === "track" ? "删除本地歌曲" : "删除歌单"}</Dialog.Title><Dialog.Close data-dialog-action="close" aria-label="取消" className="rounded-sm ide-compact-icon-button text-ide-text-secondary hover:bg-ide-hover"><X size={14} /></Dialog.Close></header>
        <div className="px-5 py-4"><Dialog.Description className="text-ui-sm/4 leading-6 text-ide-text-secondary">{confirmDialog?.kind === "track" ? <>将从本地曲库删除“{confirmDialog.track.title}”。歌单中对应条目会保留为失效状态。</> : <>确定删除歌单“{confirmDialog?.kind === "playlist" ? confirmDialog.playlist.name : ""}”？其中的歌曲文件不会被删除。</>}</Dialog.Description></div>
        <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-5 py-3"><Dialog.Close data-dialog-action="cancel" className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close><button type="button" data-dialog-action="delete" className="delete-confirm-action" onClick={() => { const request = confirmDialog; setConfirmDialog(null); if (request?.kind === "track") void removeTrack(request.track); else if (request?.kind === "playlist") void removePlaylist(request.playlist); }}>删除</button></footer>
      </DialogShell>
    </Dialog.Root>

    {lyricsOpen && <section className="music-lyrics" aria-label="歌词">
      <div className="music-lyrics-viewport" ref={lyricViewport} style={{ "--music-lyric-line-height": `${lyricLineHeight}px` } as React.CSSProperties}>
        <div className="music-lyrics-lines">
          {lyricLines.length ? lyricLines.map((line, index) => <p key={index}
            className={index === lyricIndex ? "is-current" : ""} aria-current={index === lyricIndex ? "true" : undefined}
            title={line.text}>{line.text || "\u00a0"}</p>)
            : <p className="music-lyrics-status" role="status">{lyrics || "正在加载歌词…"}</p>}
        </div>
      </div>
      <button type="button" className="music-lyrics-close" aria-label="关闭歌词" onClick={() => setLyricsOpen(false)}><X size={14} /></button>
    </section>}
    <footer className="music-player shrink-0 border-t border-ide-panel-border">
      <div className="music-now-playing"><div className={`music-cover ${playing ? "is-playing" : ""}`}>{coverSource && current && !coverFailed ? <img src={coverSource} alt={current.album || current.title} onError={() => setCoverFailed(true)} /> : <Music2 size={22} />}</div><div className="min-w-0"><strong>{current ? <MusicSearchButton term={current.title} kind="歌曲" onSearch={searchByKeyword} /> : "尚未播放"}</strong><span>{current ? <MusicSearchButton term={current.artist} kind="歌手" onSearch={searchByKeyword} /> : "从曲库选择一首歌曲"}</span></div></div>
      <div className="music-transport"><div className="music-transport-buttons"><button type="button" title={lyricsOpen ? "收起歌词" : "显示歌词"} aria-label={lyricsOpen ? "收起歌词" : "显示歌词"} disabled={!current} aria-pressed={lyricsOpen} onClick={() => setLyricsOpen(value => !value)}><Captions size={14} /></button><button type="button" title={`${playbackMode.label}（点击切换播放模式）`} aria-label={`播放模式：${playbackMode.label}，点击切换`} onClick={() => setModeIndex(index => (index + 1) % PLAYBACK_MODES.length)}><ModeIcon size={14} /></button><button type="button" title="上一首" aria-label="上一首" disabled={!canSkipTrack} onClick={() => playNext(-1)}><SkipBack size={14} /></button><button type="button" title={playing ? "暂停" : "播放"} aria-label={playing ? "暂停" : "播放"} className="music-play-button" onKeyDown={event => { if (event.code === "Space" || event.key === " ") event.preventDefault(); }} disabled={!current} onClick={() => void togglePlayback()}>{playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}</button><button type="button" title="下一首" aria-label="下一首" disabled={!canSkipTrack} onClick={() => playNext(1)}><SkipForward size={14} /></button></div><div className="music-progress"><span>{formatTime(position)}</span><label className="music-range" title={chorusLabel} style={{"--value": `${progressPercent}%`} as React.CSSProperties}>{highlightedChorus && <span className="music-chorus-highlight" role="img" aria-label={chorusLabel} style={{ left: `${highlightedChorus.start / duration * 100}%`, width: `${(highlightedChorus.end - highlightedChorus.start) / duration * 100}%` }} />}<input aria-label="播放进度" type="range" min={0} max={duration || 0} step={0.1} value={Math.min(position, duration || 0)} onChange={event => seekTo(Number(event.target.value))} onPointerUp={handleProgressPointerUp} /><output>{formatTime(position)}</output></label><span>{formatTime(duration)}</span></div></div>
      <label className="music-volume"><button type="button" aria-label={muted || volume === 0 ? "恢复音量" : "静音"} onClick={() => {
        if (muted) {
          if (audio.current) audio.current.muted = false;
          setMuted(false);
          if (volume === 0) setVolume(.75);
        } else {
          setVolume(value => value === 0 ? .75 : 0);
        }
      }}><VolumeIcon size={14} /></button><span className="music-range" style={{"--value": `${volume * 100}%`} as React.CSSProperties}><input type="range" aria-label="音量" min={0} max={1} step={0.01} value={volume} onChange={event => {
        if (muted) {
          if (audio.current) audio.current.muted = false;
          setMuted(false);
        }
        setVolume(Number(event.target.value));
      }} /></span></label>
    </footer>
  </div>;
}
