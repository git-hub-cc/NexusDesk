import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { currentFileDrag, fileDragKind, fileDropHighlight, useFileDropTarget } from "@/components/explorer/fileDrag";
import { watchExport, cancelExport, exportVideo, releaseService, createService, type Media } from "./service";
import { NativeRows } from "./NativeRows";
import { Properties } from "./Properties";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { flushPendingWrites, useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { fsApi } from "@/utils/api";
import { showError, showMessage } from "@/utils/dialogs";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import {
  moveClips,
  snapDelta,
  timecode,
  adjustClip,
  duration,
  initialTimeline,
  parseProject,
  splitClip,
  type Clip,
  type Info,
  type Operation,
  type Timeline,
  type Track,
} from "./timeline";
import "./remotion.css";

type Pane = "left" | "right";

export async function openRemotion(path: string, pane: Pane) {
  try {
    const file = path.replace(/package\.json$/i, "nexus.remotion.json");
    const snapshot = await fsApi.readFileSnapshot(file, true);
    if (snapshot.version === "missing") {
      await fsApi.writeFileSnapshot(file, JSON.stringify({ version: 1, timelines: [] }), snapshot.version);
    }
    await openWorkspaceFile(file, { pane });
  } catch (error) {
    showError(String(error));
  }
}

function send(target: HTMLIFrameElement | null, data: unknown) {
  if (target?.src) target.contentWindow?.postMessage(data, new URL(target.src).origin);
}

export function RemotionEditor({
  tab,
  pane,
  active,
  closeNative,
}: {
  tab: Tab;
  pane: Pane;
  active: boolean;
  closeNative?: () => void;
}) {
  const native = !!closeNative;
  const [overrides, setOverrides] = useState(new Map<string, Info["props"]>());
  const validation = useRef("");
  const [sourceVersion, setSourceVersion] = useState(0);
  const [running, setRunning] = useState(false);
  const [url, setUrl] = useState("");
  const [items, setItems] = useState<Info[]>([]);
  const [current, setCurrent] = useState("");
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(50);
  const [height, setHeight] = useState(58);
  const [ids, setIds] = useState<string[]>([]);
  const selected = ids[0];
  const select = (id: string) => setIds(id ? [id] : []);
  const [loop, setLoop] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [magnify, setMagnify] = useState(1);
  const [snap, setSnap] = useState(true);
  const [guide, setGuide] = useState<number>();
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [pinned, setPinned] = useState(false);
  const [view, setView] = useState({ left: 0, width: 1200, top: 0, height: 600 });
  const viewport = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const resume = useRef(false);
  const clipboard = useRef<Track[]>([]);
  const [retry, setRetry] = useState(false);
  const [restart, setRestart] = useState(0);
  const [replaceId, setReplaceId] = useState("");
  const [inline, setInline] = useState(false);
  const [draft, setDraft] = useState<Timeline>();
  const [asset, setAsset] = useState("");
  const [trackId, setTrackId] = useState("");
  const [properties, setProperties] = useState(false);
  const [gpuStatus, setGpuStatus] = useState("");
  const [bitrate, setBitrate] = useState("10");
  const [settings, setSettings] = useState(false);
  const [progress, setProgress] = useState("");
  const [media, setMedia] = useState(new Map<string, Media>());
  const service = useRef<ReturnType<typeof createService> | null>(null);
  const loading = useRef(new Map<string, number>());
  const density = zoom <= 24 ? 24 : zoom <= 60 ? 48 : zoom <= 120 ? 96 : 192;
  const drop = useFileDropTarget();
  const iframe = useRef<HTMLIFrameElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLOutputElement>(null);
  const frame = useRef(0);
  const history = useRef({ past: [] as string[], future: [] as string[], last: tab.content });
  const content = tab.content ?? "";
  const project = useMemo(() => parseProject(content), [content]);
  const info = items.find((item) => item.id === current) ?? items[0];
  const saved = useMemo(() => {
    if (!info) return;
    if (!native) return project?.timelines.find((t) => t.id === info.id) ?? initialTimeline(info);
    const original = initialTimeline(info);
    original.tracks[0].clips[0].native = true;
    original.tracks[0].clips[0].props = overrides.get(info.id);
    return original;
  }, [project, info, native, overrides]);
  const timeline = draft ?? saved;
  const frames = timeline ? duration(timeline) : 1;
  const scale = zoom / (info?.fps ?? 30);
  const selectedClip = timeline?.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
  const locked = timeline?.tracks.some((t) => t.locked && t.clips.some((c) => c.id === selected));
  const drag = useRef<{
    ids: string[];
    y: number;
    visual?: "position" | "scale";
    x: number;
    clip: Clip;
    op: Operation;
    base: Timeline;
    result?: Timeline;
  } | null>(null);

  useEffect(() => watchExport(tab.path, setProgress), [tab.path]);
  useEffect(() => {
    if (!running) return;
    let disposed = false;
    const pending = loading.current;
    let key = "";
    const stop = (id: string) => void invoke("remotion_stop", { id }).catch((reason) => showError(String(reason)));
    const api = createService(tab.path);
    service.current = api;
    service.current.start
      .then(([id, address]) => {
        if (disposed) return stop(id);
        key = id;
        setUrl(address);
      })
      .catch((reason) => {
        if (!disposed) setError(String(reason));
      });
    return () => {
      disposed = true;
      service.current = null;
      pending.clear();
      setMedia(new Map());
      if (key) releaseService(tab.path, api, () => stop(key));
    };
  }, [running, tab.path, restart]);

  useEffect(() => {
    const api = service.current;
    if (!api || !url) return;
    for (const clip of timeline?.tracks.flatMap((t) => t.clips) ?? []) {
      const path = clip.asset;
      if (!path || media.get(path)?.level === density || loading.current.get(path) === density) continue;
      loading.current.set(path, density);
      api
        .request({ action: "inspect", density, asset: path })
        .then((result) => {
          if (service.current === api && loading.current.get(path) === density && result.media)
            setMedia((old) => new Map(old).set(path, result.media!));
        })
        .catch((reason) => {
          if (service.current === api) setError(String(reason));
        });
    }
  }, [media, timeline, url, density]);

  useEffect(() => {
    if (!active) send(iframe.current, { action: "pause" });
  }, [active]);

  useEffect(() => {
    if (!url) return;
    const paint = () => {
      preview.current?.querySelectorAll<HTMLElement>(".rm-box").forEach((box) => {
        box.hidden = frame.current < Number(box.dataset.start) || frame.current >= Number(box.dataset.end);
      });
      if (head.current) head.current.style.transform = "translateX(" + frame.current * scale + "px)";
      if (clock.current && info)
        clock.current.value =
          timecode(frame.current, info.fps) +
          " / " +
          timecode(frames, info.fps) +
          " · " +
          frame.current +
          "/" +
          frames +
          " 帧";
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.current?.contentWindow || event.origin !== new URL(url).origin) return;
      const data = event.data;
      if (
        Array.isArray(data?.items) &&
        data.items.every(
          (item: Info) =>
            item &&
            typeof item.id === "string" &&
            [item.width, item.height, item.durationInFrames, item.fps].every(
              (value) => Number.isFinite(value) && value > 0,
            ),
        )
      ) {
        setError("");
        validation.current = "";
        setItems(data.items);
      }
      if (native && data?.validated && data.validated === validation.current) {
        validation.current = "";
        if (!data.error && data.id === info?.id) {
          setOverrides((old) => new Map(old).set(data.id, data.props));
          if (
            data.dimensions &&
            ["width", "height", "fps", "durationInFrames"].every(
              (key) => Number.isFinite(data.dimensions[key]) && data.dimensions[key] > 0,
            )
          ) {
            const { width, height, fps, durationInFrames } = data.dimensions;
            setItems((old) =>
              old.map((item) => (item.id === data.id ? { ...item, width, height, fps, durationInFrames } : item)),
            );
          }
          setError("");
        }
      }
      if (data?.rebuild) setRetry(true);
      if (data?.assetChanged) {
        loading.current.clear();
        setMedia(new Map());
      }
      if (data?.recovered) {
        setError("");
        if (native) setSourceVersion((value) => value + 1);
      }
      if (data?.error) setError(String(data.error));
      if (Number.isInteger(data?.frame)) {
        frame.current = Math.min(frames - 1, data.frame);
        paint();
      }
      if (typeof data?.playing === "boolean") setPlaying(data.playing);
    };
    frame.current = Math.min(frames - 1, frame.current);
    paint();
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [url, frames, info, scale, playing, progress, timeline, native]);

  useEffect(() => {
    if (!retry || progress || draft) return;
    const timeout = setTimeout(() => {
      resume.current = playing;
      setRetry(false);
      setRestart((n) => n + 1);
    }, 500);
    return () => clearTimeout(timeout);
  }, [retry, progress, draft, playing]);
  const sent = useRef<{ info: Info; timeline: Timeline } | null>(null);
  useEffect(() => {
    if (info) send(iframe.current, { controls: { loop, speed, volume } });
  }, [info, loop, speed, volume]);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () =>
      setView({ left: node.scrollLeft, width: node.clientWidth, top: node.scrollTop, height: node.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) {
        event.preventDefault();
        setZoom((v) => Math.max(12, Math.min(240, v * Math.exp(-event.deltaY / 500))));
      } else if (event.shiftKey && event.deltaY) {
        event.preventDefault();
        node.scrollLeft += event.deltaY;
      }
    };
    node.addEventListener("wheel", wheel, { passive: false });
    node.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("scroll", measure);
    };
  }, [info]);
  useEffect(() => {
    if (!timeline || !info) return;
    const animation = requestAnimationFrame(() => {
      const previous = sent.current;
      const next = { ...timeline, duration: frames };
      if (previous?.info === info && previous.timeline.id === next.id) {
        const before = new Map(previous.timeline.tracks.map((t) => [t.id, t]));
        const changes = next.tracks.flatMap((track) => {
          const old = before.get(track.id);
          if (old === track) return [];
          const { clips, ...meta } = track;
          const previousClips = new Map(old?.clips.map((c) => [c.id, c]));
          const changed = clips.filter((c) => {
            const prior = previousClips.get(c.id);
            return c !== prior && JSON.stringify(c) !== JSON.stringify(prior);
          });
          return [{ ...meta, clips: changed, order: clips.map((c) => c.id) }];
        });
        send(iframe.current, { changes, order: next.tracks.map((t) => t.id), duration: frames });
      } else {
        send(iframe.current, { timeline: next, restore: { frame: frame.current, playing: resume.current } });
        resume.current = false;
      }
      sent.current = { info, timeline: next };
    });
    return () => cancelAnimationFrame(animation);
  }, [timeline, frames, info]);

  useEffect(() => {
    if (content === history.current.last) return;
    history.current = { last: content, past: [], future: [] };
    drag.current = null;
    setDraft(undefined);
  }, [content]);

  if (!native && (!project || tab.readOnly))
    return <div className="p-4">时间轴格式无效或文件只读，请检查 nexus.remotion.json。</div>;

  function write(text: string) {
    history.current.last = text;
    useWorkspaceStore.getState().updateTabContent(tab.id, text, pane);
  }
  function commit(next: Timeline) {
    if (native || !project) return;
    const text = JSON.stringify(
      { ...project, timelines: [...project.timelines.filter((t) => t.id !== next.id), next] },
      null,
      2,
    );
    if (content === text || drag.current) return;
    history.current.past = [...history.current.past.slice(-99), content];
    history.current.future = [];
    write(text);
  }
  function undo(redo = false) {
    if (drag.current) return;
    const { past, future } = history.current;
    const next = (redo ? future : past).pop();
    if (next === undefined) return;
    (redo ? past : future).push(content);
    write(next);
  }
  function seek(value: number) {
    frame.current = Math.max(0, Math.min(frames - 1, Math.round(value)));
    send(iframe.current, { seek: frame.current });
  }
  function edit(fn: (clip: Clip) => Clip[]) {
    if (!timeline || !selectedClip) return;
    commit({
      ...timeline,
      tracks: timeline.tracks.map((t) => ({
        ...t,
        clips: t.locked ? t.clips : t.clips.flatMap((c) => (ids.includes(c.id) ? fn(c) : [c])),
      })),
    });
  }
  function copySelection() {
    clipboard.current =
      timeline?.tracks
        .map((t) => ({ ...t, clips: t.clips.filter((c) => ids.includes(c.id)) }))
        .filter((t) => t.clips.length) ?? [];
  }
  function paste(duplicate = false) {
    if (!timeline) return;
    if (duplicate) copySelection();
    const clips = clipboard.current.flatMap((t) => t.clips);
    if (!clips.length) return;
    const offset =
      (duplicate ? Math.max(...clips.map((c) => c.from + c.length)) : frame.current) -
      Math.min(...clips.map((c) => c.from));
    const added: string[] = [];
    const tracks = [...timeline.tracks];
    for (const source of clipboard.current) {
      let index = tracks.findIndex((t) => t.id === source.id && t.kind === source.kind && !t.locked);
      if (index < 0) index = tracks.push({ id: crypto.randomUUID(), kind: source.kind, clips: [] }) - 1;
      const copies = source.clips.map((c) => {
        const id = crypto.randomUUID();
        added.push(id);
        return { ...c, id, from: c.from + offset };
      });
      tracks[index] = { ...tracks[index], clips: [...tracks[index].clips, ...copies] };
    }
    commit({ ...timeline, tracks });
    setIds(added);
  }
  function fullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else
      void preview.current
        ?.requestFullscreen()
        .then(() => preview.current?.focus())
        .catch((e) => showError(String(e)));
  }
  function add(kind: Track["kind"]) {
    if (!timeline) return;
    const track = { kind, id: crypto.randomUUID(), clips: [] };
    commit({ ...timeline, tracks: kind === "video" ? [track, ...timeline.tracks] : [...timeline.tracks, track] });
  }
  function update(track: Track) {
    if (timeline) commit({ ...timeline, tracks: timeline.tracks.map((t) => (t.id === track.id ? track : t)) });
  }
  function startDrag(event: PointerEvent, clip: Clip, op: Operation, visual?: "position" | "scale") {
    if (!timeline || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    container.current?.focus();
    setMenu(undefined);
    if (!visual && (event.ctrlKey || event.shiftKey)) {
      setIds(ids.includes(clip.id) ? ids.filter((id) => id !== clip.id) : [clip.id, ...ids]);
      return;
    }
    const group = !visual && op === "move" && ids.includes(clip.id) ? ids : [clip.id];
    setIds(group);
    if (timeline.tracks.some((t) => t.locked && t.clips.includes(clip))) return;
    resume.current = playing;
    send(iframe.current, { action: "pause" });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { clip, op, visual, ids: group, y: event.clientY, base: timeline, x: event.clientX };
  }
  function move(event: PointerEvent) {
    const d = drag.current;
    if (!d) return;
    const seconds = media.get(d.clip.asset ?? "")?.seconds;
    const limit =
      items.find((item) => item.id === d.clip.source)?.durationInFrames ??
      (seconds ? Math.ceil(seconds * info.fps) : Infinity);
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (!d.result && Math.abs(dx) + Math.abs(dy) < 3) return;
    if (!d.visual && !viewport.current?.hasPointerCapture(event.pointerId))
      viewport.current?.setPointerCapture(event.pointerId);
    const raw = Math.round(dx / scale);
    const result =
      snap && !d.visual && !event.altKey
        ? snapDelta(d.base, d.ids, d.op, raw, info.fps, scale, frame.current)
        : { delta: raw, guide: undefined };
    setGuide(result.guide);
    if (!d.visual && d.op === "move") {
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-track]")
        ?.dataset.track;
      d.result = moveClips(d.base, d.ids, result.delta, target);
      setDraft(d.result);
      return;
    }
    const bounds = iframe.current!.getBoundingClientRect();
    const factor = Math.min(bounds.width / info.width, bounds.height / info.height);
    const clip =
      d.visual === "position"
        ? { ...d.clip, x: Math.round((d.clip.x ?? 0) + dx / factor), y: Math.round((d.clip.y ?? 0) + dy / factor) }
        : d.visual === "scale"
          ? { ...d.clip, scale: Math.max(0.01, (d.clip.scale ?? 1) * Math.exp((dx + dy) / 180)) }
          : adjustClip(d.clip, d.op, result.delta, limit);
    d.result = {
      ...d.base,
      tracks: d.base.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === clip.id ? clip : c)) })),
    };
    setDraft(d.result);
  }
  function finish(cancel = false) {
    if (!drag.current) return;
    setGuide(undefined);
    if (resume.current) send(iframe.current, { action: "play" });
    resume.current = false;
    const result = drag.current.result;
    drag.current = null;
    setDraft(undefined);
    if (!cancel && result) commit(result);
  }
  function scrub(event: PointerEvent) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    seek((event.clientX - event.currentTarget.getBoundingClientRect().left) / scale);
  }

  const toggle = () => send(iframe.current, { action: "toggle" });
  const step = zoom < 32 ? 5 : zoom < 60 ? 2 : 1;
  const first = Math.max(0, Math.floor(view.left / zoom / step) - 2);
  const track = timeline?.tracks.find((t) => t.id === trackId);
  async function insert(target: Track, from: number, paths: string[], relative = false) {
    const api = service.current;
    if (!timeline || !api || target.locked) return;
    try {
      const assets = relative
        ? [{ asset: paths[0], ...(await api.request({ action: "inspect", asset: paths[0] })).media! }]
        : (await api.request({ action: "import", paths })).assets!;
      if (api !== service.current || !assets.length) return;
      if (history.current.last !== content || drag.current) throw Error("时间轴已变动，请重新添加素材");
      const clips = [...target.clips];
      for (const item of assets) {
        if ((item.kind === "audio") !== (target.kind === "audio")) throw Error("请将素材拖到对应的音频或视频轨道");
        setMedia((old) => new Map(old).set(item.asset, item));
        const length = Math.max(1, Math.ceil((item.seconds || 5) * info.fps));
        if (relative && replaceId && clips.some((c) => c.id === replaceId)) {
          const index = clips.findIndex((c) => c.id === replaceId);
          clips[index] = {
            ...clips[index],
            asset: item.asset,
            image: item.kind === "image",
            trim: 0,
            rate: 1,
            length: Math.min(length, clips[index].length),
          };
          break;
        }
        clips.push({ id: crypto.randomUUID(), asset: item.asset, from, trim: 0, length, image: item.kind === "image" });
        from += length;
      }
      update({ ...target, clips });
      setReplaceId("");
      setTrackId("");
      setAsset("");
      setError("");
    } catch (reason) {
      showError(String(reason));
    }
  }
  async function render(form: FormData) {
    const api = service.current;
    if (!timeline || !api) return;
    try {
      const startFrame = Number(form.get("start")),
        endFrame = Number(form.get("end"));
      if (startFrame > endFrame) throw Error("结束帧不能早于起始帧");
      const output = await save({ defaultPath: info.id + ".mp4", filters: [{ name: "MP4", extensions: ["mp4"] }] });
      if (!output) return;
      setSettings(false);
      const result = await exportVideo(
        tab.path,
        api,
        {
          action: "export",
          info,
          timeline: { ...timeline, duration: frames },
          output,
          startFrame,
          endFrame,
          outWidth: Number(form.get("width")),
          outHeight: Number(form.get("height")),
          outFps: Number(form.get("fps")),
          audioBitrate: Number(form.get("audio")),
          bitrate: Number(form.get("bitrate")) * 1e6,
          mode: form.get("mode"),
        },
        setProgress,
      );
      if (result.done) showMessage(output, "视频已导出");
    } catch (reason) {
      showError(String(reason));
    }
  }
  return (
    <div
      ref={container}
      className="remotion absolute inset-0 flex flex-col text-ui-sm select-none ide-content-surface"
      tabIndex={0}
      onPointerDown={(e) => {
        useWorkspaceStore.getState().setFocusedPane(pane);
        if (!(e.target as HTMLElement).closest(".rm-menu")) setMenu(undefined);
      }}
      onKeyDown={(event) => {
        if (
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLSelectElement ||
          event.target instanceof HTMLTextAreaElement
        )
          return;
        const key = event.key.toLowerCase();
        if (native && (event.ctrlKey || ["delete", "s"].includes(key))) return;
        if (event.ctrlKey && key === "s") void flushPendingWrites().catch((reason) => showError(String(reason)));
        else if (event.ctrlKey && ["z", "y"].includes(key)) undo(key === "y" || event.shiftKey);
        else if (event.ctrlKey && key === "b") edit((c) => splitClip(c, frame.current));
        else if (event.ctrlKey && key === "d") paste(true);
        else if (event.ctrlKey && key === "c") copySelection();
        else if (event.ctrlKey && key === "v") paste();
        else if (!event.ctrlKey && key === "s") setSnap(!snap);
        else if (!event.ctrlKey && key === "l") setLoop(!loop);
        else if (!event.ctrlKey && key === "f") fullscreen();
        else if (key === " ") toggle();
        else if (key === "delete") edit(() => []);
        else if (key === "escape") {
          finish(true);
          setMenu(undefined);
          setSettings(false);
          setProperties(false);
          setInline(false);
          if (document.fullscreenElement) fullscreen();
        } else if (key === "home" || key === "end") seek(key === "home" ? 0 : frames - 1);
        else if (key === "arrowleft" || key === "arrowright")
          seek(frame.current + (key === "arrowleft" ? -1 : 1) * (event.shiftKey ? 10 : 1));
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="workspace-toolbar flex gap-2 px-2 overflow-x-auto">
        <strong>Remotion</strong>
        {native && <button onClick={closeNative}>返回 package.json</button>}
        {info && (
          <>
            <select
              className="ide-control"
              value={info.id}
              onChange={(e) => {
                validation.current = "";
                frame.current = 0;
                setCurrent(e.target.value);
                select("");
                setTrackId("");
                seek(0);
              }}
            >
              {items.map((item) => (
                <option key={item.id}>{item.id}</option>
              ))}
            </select>
            <span>
              {info.width} × {info.height} · {info.fps} FPS
            </span>
          </>
        )}
        <span className="ml-auto">{native ? "原生项目" : tab.saveError || (tab.isDirty ? "保存中…" : "已保存")}</span>
        {(info || progress) &&
          (progress ? (
            <>
              <output>{progress}</output>
              <button onClick={() => void cancelExport(tab.path)?.catch((e) => showError(String(e)))}>取消导出</button>
            </>
          ) : (
            <button
              onClick={() => {
                setSettings(!settings);
                if (!settings) {
                  setGpuStatus("检测中…");
                  void service.current
                    ?.request({ action: "gpu" })
                    .then((r) => setGpuStatus(r.device ?? "软件编码"))
                    .catch((e) => setGpuStatus(String(e)));
                }
              }}
            >
              导出 MP4
            </button>
          ))}
        {running && (
          <button
            disabled={!!progress}
            onClick={() => {
              validation.current = "";
              setOverrides(new Map());
              setRunning(false);
              setItems([]);
              setUrl("");
              setPlaying(false);
              setError("");
            }}
          >
            停止预览
          </button>
        )}
      </div>
      {error && (
        <div role="alert" className="text-ide-status-yellow px-2 select-text overflow-auto">
          {error}
        </div>
      )}
      {!running ? (
        <div className="m-auto text-center">
          <p className="mb-3">预览将运行本地项目代码，请仅启动受信任的项目。</p>
          <button className="ide-button ide-button-primary" onClick={() => setRunning(true)}>
            启动 Remotion 预览
          </button>
        </div>
      ) : (
        <>
          <div
            ref={preview}
            tabIndex={-1}
            className="rm-preview relative shrink-0 bg-black overflow-hidden"
            style={{ height: height + "%" }}
          >
            {!info && <span className="absolute inset-4 text-white">正在加载项目…</span>}
            {url && (
              <iframe
                title="Remotion 画面"
                ref={iframe}
                sandbox="allow-scripts allow-same-origin"
                src={url}
                style={{ transform: "scale(" + magnify + ")" }}
                className="absolute inset-0 w-full h-full pointer-events-none"
              />
            )}
            <button className="absolute inset-0 w-full" aria-label="播放或暂停" onClick={toggle} />
            {!native && info && timeline && (
              <div
                className="rm-stage absolute inset-0 m-auto pointer-events-none"
                style={{
                  height: "min(100%, " + (100 * info.height) / info.width + "cqw)",
                  aspectRatio: info.width + "/" + info.height,
                  width: "min(100%, " + (100 * info.width) / info.height + "cqh)",
                  transform: "scale(" + magnify + ")",
                }}
              >
                {timeline.tracks
                  .slice()
                  .reverse()
                  .filter((t) => t.kind === "video" && !t.hidden && !t.locked)
                  .flatMap((t) =>
                    t.clips.map((c) => (
                      <div
                        key={c.id}
                        data-source={!!c.source}
                        data-start={c.from}
                        data-end={c.from + c.length}
                        data-selected={c.id === selected}
                        className="rm-box"
                        style={{
                          left: 50 + ((c.x ?? 0) * 100) / info.width + "%",
                          top: 50 + ((c.y ?? 0) * 100) / info.height + "%",
                          width:
                            c.text !== undefined
                              ? Math.min(100, Math.max(4, (c.text.length * (c.fontSize ?? 64) * 100) / info.width)) +
                                "%"
                              : "100%",
                          height: c.text !== undefined ? ((c.fontSize ?? 64) * 130) / info.height + "%" : "100%",
                          transform: "translate(-50%,-50%) scale(" + (c.scale ?? 1) + ")",
                        }}
                        onPointerDown={(e) => startDrag(e, c, "move", "position")}
                        onPointerMove={move}
                        onPointerUp={() => finish()}
                        onPointerCancel={() => finish(true)}
                        onDoubleClick={() => {
                          select(c.id);
                          if (c.text !== undefined) setInline(true);
                          else setProperties(true);
                        }}
                      >
                        {c.id === selected && (
                          <button
                            className="absolute rm-handle"
                            aria-label="调整尺寸"
                            onPointerDown={(e) => startDrag(e, c, "move", "scale")}
                          />
                        )}
                        {inline && c.id === selected && c.text !== undefined && (
                          <input
                            autoFocus
                            className="ide-control w-full"
                            value={c.text}
                            onPointerDown={(e) => e.stopPropagation()}
                            onChange={(e) => edit((v) => [v.id === c.id ? { ...v, text: e.target.value } : v])}
                            onBlur={() => setInline(false)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
                            }}
                          />
                        )}
                      </div>
                    )),
                  )}
              </div>
            )}
            {settings && info ? (
              <form
                key={info.id + frames}
                className="rm-panel absolute right-2 top-2 p-3 overflow-auto max-h-full"
                onSubmit={(e) => {
                  e.preventDefault();
                  void render(new FormData(e.currentTarget));
                }}
              >
                <strong>
                  {info.id} · 全部 {frames} 帧
                </strong>
                <label>
                  编码
                  <select name="mode" className="ide-control">
                    <option value="gpu">GPU 优先</option>
                    <option value="cpu">软件编码</option>
                    <option value="standard">Remotion 标准导出</option>
                  </select>
                </label>
                <label>
                  H.264 Mbps
                  <input
                    name="bitrate"
                    type="number"
                    required
                    value={bitrate}
                    onChange={(e) => setBitrate(e.target.value)}
                    min="1"
                    max="100"
                    className="ide-control"
                  />
                </label>
                <label>
                  质量
                  <select
                    className="ide-control"
                    value={["5", "10", "20"].includes(bitrate) ? bitrate : ""}
                    onChange={(e) => setBitrate(e.target.value)}
                  >
                    <option value="" disabled>
                      自定义
                    </option>
                    <option value="5">经济</option>
                    <option value="10">标准</option>
                    <option value="20">高</option>
                  </select>
                </label>
                <label>
                  AAC kbps
                  <select name="audio" className="ide-control" defaultValue="192">
                    {[96, 128, 192, 256, 320].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
                {(
                  [
                    ["width", "输出宽度", info.width, 2, 16384, 2],
                    ["height", "输出高度", info.height, 2, 16384, 2],
                    ["fps", "输出帧率", info.fps, 1, 240, "any"],
                    ["start", "起始帧", 0, 0, frames - 1, 1],
                    ["end", "结束帧（含）", frames - 1, 0, frames - 1, 1],
                  ] as const
                ).map(([name, label, value, min, max, step]) => (
                  <label key={name}>
                    {label}
                    <input
                      required
                      className="ide-control"
                      name={name}
                      type="number"
                      min={min}
                      max={max}
                      step={step}
                      defaultValue={value}
                    />
                  </label>
                ))}
                <p>GPU · {gpuStatus}</p>
                <p>组件内音频建议使用标准导出</p>
                <button type="button" onClick={() => setSettings(false)}>
                  取消
                </button>
                <button>选择位置并导出</button>
              </form>
            ) : native && properties && info ? (
              <form
                key={info.id}
                className="rm-panel absolute right-2 top-2 p-2 flex flex-col gap-2 max-h-full overflow-auto"
                onSubmit={(e) => {
                  e.preventDefault();
                  try {
                    const props = JSON.parse(String(new FormData(e.currentTarget).get("props")));
                    if (!props || typeof props !== "object" || Array.isArray(props)) throw Error("请输入 JSON 对象");
                    validation.current = crypto.randomUUID();
                    send(iframe.current, { validateProps: { id: info.id, props, request: validation.current } });
                  } catch (reason) {
                    setError(String(reason));
                  }
                }}
              >
                <strong>Props · {info.schema ? "Schema 校验" : "JSON"} · 仅本次预览和导出</strong>
                <textarea
                  aria-label="合成参数"
                  name="props"
                  className="ide-control font-mono"
                  rows={8}
                  defaultValue={
                    overrides.has(info.id)
                      ? JSON.stringify(overrides.get(info.id), null, 2)
                      : (info.defaults ?? JSON.stringify(info.props ?? {}, null, 2))
                  }
                />
                <div>
                  <button>应用参数</button>
                  <button type="button" onClick={() => setProperties(false)}>
                    关闭
                  </button>
                </div>
              </form>
            ) : (
              (properties || pinned) &&
              !locked &&
              selectedClip && (
                <Properties
                  key={selected}
                  clip={selectedClip}
                  info={info}
                  audio={!!timeline?.tracks.some((t) => t.kind === "audio" && t.clips.includes(selectedClip))}
                  pinned={pinned}
                  pin={() => setPinned(!pinned)}
                  change={(patch) => edit((c) => [c.id === selected ? { ...c, ...patch } : c])}
                  close={() => {
                    setProperties(false);
                    setPinned(false);
                  }}
                />
              )
            )}
          </div>
          <div
            className="ide-resize-handle ide-resize-handle-y relative"
            role="separator"
            aria-label="调整预览高度"
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              const bounds = container.current?.getBoundingClientRect();
              if (bounds && e.currentTarget.hasPointerCapture(e.pointerId))
                setHeight(
                  Math.max(
                    20,
                    Math.min(
                      72,
                      ((e.clientY - bounds.top - e.currentTarget.offsetTop + e.currentTarget.clientTop) /
                        bounds.height) *
                        100 +
                        height,
                    ),
                  ),
                );
            }}
            onDoubleClick={() => setHeight(58)}
          />
          {timeline && (
            <>
              <div className="flex items-center gap-1 px-2 py-1 overflow-x-auto shrink-0">
                <button onClick={() => seek(frame.current - 1)}>上一帧</button>
                <button onClick={toggle}>{playing ? "暂停" : "播放"}</button>
                <button onClick={() => seek(frame.current + 1)}>下一帧</button>
                <output ref={clock} className="tabular-nums mx-2" />
                <button aria-pressed={loop} onClick={() => setLoop(!loop)}>
                  循环
                </button>
                <select
                  aria-label="播放速度"
                  className="ide-control"
                  value={speed}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                >
                  {[0.25, 0.5, 1, 1.5, 2, 3, 4].map((v) => (
                    <option key={v} value={v}>
                      {v}×
                    </option>
                  ))}
                </select>
                <input
                  aria-label="预览音量"
                  type="range"
                  min="0"
                  max="1"
                  step=".05"
                  value={volume}
                  onChange={(e) => setVolume(Number(e.target.value))}
                />
                <select
                  aria-label="预览缩放"
                  className="ide-control"
                  value={magnify}
                  onChange={(e) => setMagnify(Number(e.target.value))}
                >
                  {[0.25, 0.5, 1, 1.5, 2].map((v) => (
                    <option key={v} value={v}>
                      {v === 1 ? "适应窗口" : v * 100 + "%"}
                    </option>
                  ))}
                </select>
                <button onClick={fullscreen}>全屏</button>
                {native ? (
                  <button
                    aria-pressed={properties}
                    onClick={() => {
                      setSettings(false);
                      setProperties(!properties);
                    }}
                  >
                    合成参数
                  </button>
                ) : (
                  <>
                    <button aria-pressed={snap} onClick={() => setSnap(!snap)}>
                      吸附
                    </button>
                    <button onClick={() => add("video")}>＋视频轨</button>
                    <button onClick={() => add("audio")}>＋音轨</button>
                    <button
                      onClick={() => {
                        const clip = {
                          id: crypto.randomUUID(),
                          text: "文字",
                          from: frame.current,
                          trim: 0,
                          length: Math.round(info.fps * 5),
                        };
                        commit({
                          ...timeline,
                          tracks: [{ id: crypto.randomUUID(), kind: "video", clips: [clip] }, ...timeline.tracks],
                        });
                        select(clip.id);
                        setProperties(true);
                        setSettings(false);
                      }}
                    >
                      ＋文字
                    </button>
                    <button disabled={!selectedClip} onClick={() => setProperties(!properties)}>
                      属性
                    </button>
                    <button disabled={!selectedClip} onClick={() => edit((c) => splitClip(c, frame.current))}>
                      分割
                    </button>
                    <button disabled={!selectedClip} onClick={() => edit(() => [])}>
                      删除
                    </button>
                    <button disabled={!history.current.past.length} onClick={() => undo()}>
                      撤销
                    </button>
                    <button disabled={!history.current.future.length} onClick={() => undo(true)}>
                      重做
                    </button>
                  </>
                )}
                <input
                  type="range"
                  aria-label="时间轴缩放"
                  min="12"
                  max="240"
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
              </div>
              {track && (
                <form
                  className="flex gap-2 px-2 py-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const path = asset.trim().replaceAll("\\", "/");
                    if (!path || path.includes("..") || path.startsWith("/") || path.includes(":")) return;
                    void insert(track, frame.current, [path], true);
                  }}
                >
                  <input
                    className="ide-control flex-1"
                    placeholder="输入相对 public 的素材路径，如 audio/music.mp3"
                    value={asset}
                    onChange={(e) => setAsset(e.target.value)}
                  />
                  <button>{replaceId ? "替换素材" : "添加素材"}</button>
                  {!replaceId && !track.locked && track.kind === "video" && (
                    <button
                      type="button"
                      onClick={() => {
                        update({
                          ...track,
                          clips: [
                            ...track.clips,
                            {
                              ...initialTimeline(info).tracks[0].clips[0],
                              id: crypto.randomUUID(),
                              from: frame.current,
                            },
                          ],
                        });
                        setTrackId("");
                      }}
                    >
                      添加当前合成
                    </button>
                  )}
                  <button type="button" onClick={() => setTrackId("")}>
                    取消
                  </button>
                </form>
              )}
              {menu && selectedClip && (
                <div
                  className="rm-menu rm-panel fixed flex flex-col p-1 z-50"
                  style={{
                    left: Math.min(menu.x, window.innerWidth - 150),
                    top: Math.min(menu.y, window.innerHeight - 250),
                  }}
                  onClick={() => setMenu(undefined)}
                >
                  <button disabled={locked} onClick={() => setProperties(true)}>
                    片段属性
                  </button>
                  {selectedClip.asset && (
                    <button
                      disabled={locked}
                      onClick={() => {
                        setReplaceId(selected);
                        setTrackId(timeline.tracks.find((t) => t.clips.includes(selectedClip))!.id);
                      }}
                    >
                      替换素材
                    </button>
                  )}
                  {selectedClip.text !== undefined && (
                    <button
                      disabled={locked}
                      onClick={() => {
                        seek(selectedClip.from);
                        setInline(true);
                      }}
                    >
                      编辑文字
                    </button>
                  )}
                  <button onClick={copySelection}>复制</button>
                  <button onClick={() => paste()}>粘贴到播放头</button>
                  <button onClick={() => paste(true)}>创建副本</button>
                  <button disabled={locked} onClick={() => edit((c) => splitClip(c, frame.current))}>
                    分割
                  </button>
                  <button disabled={locked} onClick={() => edit(() => [])}>
                    删除
                  </button>
                </div>
              )}
              <div
                ref={viewport}
                className="flex-1 min-h-0 overflow-auto"
                onPointerMove={move}
                onPointerUp={() => finish()}
                onPointerCancel={() => finish(true)}
              >
                <div
                  className="rm-lanes"
                  style={{ width: "calc(var(--label) + " + Math.ceil(frames * scale + 80) + "px)" }}
                >
                  <div
                    className="rm-ruler"
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      scrub(e);
                    }}
                    onPointerMove={scrub}
                  >
                    {Array.from(
                      {
                        length: Math.max(
                          0,
                          Math.min(
                            Math.ceil(frames / info.fps / step) - first,
                            Math.ceil(view.width / zoom / step) + 5,
                          ),
                        ),
                      },
                      (_, i) => (
                        <span className="absolute" key={i} style={{ left: (i + first) * zoom * step }}>
                          {(i + first) * step}s
                        </span>
                      ),
                    )}
                  </div>
                  {native
                    ? service.current && (
                        <NativeRows
                          key={sourceVersion}
                          api={service.current}
                          info={info}
                          pane={pane}
                          scale={scale}
                          seek={seek}
                        />
                      )
                    : timeline.tracks.map((t, index) =>
                        index * 47 < view.top - 100 || index * 47 > view.top + view.height + 100 ? (
                          <div key={t.id} className="rm-spacer" />
                        ) : (
                          <div
                            key={t.id}
                            data-track={t.id}
                            className="rm-spacer relative flex border-t border-ide-panel-border"
                          >
                            <div className="rm-label">
                              <span>
                                {t.kind === "video" ? "视" : "音"}
                                {index + 1}
                              </span>
                              {t.kind === "video" && (
                                <button
                                  aria-pressed={!!t.hidden}
                                  title="隐藏画面"
                                  onClick={() => update({ ...t, hidden: !t.hidden })}
                                >
                                  隐
                                </button>
                              )}
                              <button
                                aria-pressed={!!t.muted}
                                title="静音"
                                onClick={() => update({ ...t, muted: !t.muted })}
                              >
                                静
                              </button>
                              <button
                                aria-pressed={!!t.solo}
                                title="独奏"
                                onClick={() => update({ ...t, solo: !t.solo })}
                              >
                                独
                              </button>
                              <button
                                aria-pressed={!!t.locked}
                                title="锁定"
                                onClick={() => update({ ...t, locked: !t.locked })}
                              >
                                锁
                              </button>
                              <button
                                disabled={t.locked}
                                title="添加片段"
                                onClick={() => {
                                  setReplaceId("");
                                  setTrackId(t.id);
                                }}
                              >
                                ＋
                              </button>
                              {!t.locked && !t.clips.length && (
                                <button
                                  title="移除空轨道"
                                  onClick={() =>
                                    commit({ ...timeline, tracks: timeline.tracks.filter((v) => v !== t) })
                                  }
                                >
                                  ×
                                </button>
                              )}
                            </div>
                            <div
                              className={"relative flex-1 " + (drop.target === t.id ? fileDropHighlight : "")}
                              onDragOver={(e) => {
                                if (fileDragKind(e.dataTransfer)) drop.over(e, "copy", t.id);
                              }}
                              onDragLeave={drop.leave}
                              onDrop={(e) => {
                                const files = currentFileDrag(e.dataTransfer);
                                if (!files) return;
                                e.preventDefault();
                                e.stopPropagation();
                                void insert(
                                  t,
                                  Math.max(
                                    0,
                                    Math.round((e.clientX - e.currentTarget.getBoundingClientRect().left) / scale),
                                  ),
                                  files.entries.filter((entry) => entry.file).map((entry) => entry.path),
                                );
                              }}
                            >
                              {t.clips
                                .filter(
                                  (c) =>
                                    index * 47 >= view.top - 100 &&
                                    index * 47 <= view.top + view.height &&
                                    (c.from + c.length) * scale >= view.left - 240 &&
                                    c.from * scale <= view.left + view.width + 240,
                                )
                                .map((c) => (
                                  <div
                                    key={c.id}
                                    className="rm-clip"
                                    data-selected={ids.includes(c.id)}
                                    data-kind={t.kind}
                                    title={
                                      (c.name || c.source || c.asset || c.text) +
                                      " · " +
                                      c.from +
                                      " 帧起 · 长度 " +
                                      c.length
                                    }
                                    style={{
                                      left: c.from * scale,
                                      width: Math.max(3, c.length * scale),
                                      opacity: t.muted ? 0.45 : 1,
                                    }}
                                    onDoubleClick={() => setProperties(true)}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      if (!ids.includes(c.id)) select(c.id);
                                      else setIds([c.id, ...ids.filter((id) => id !== c.id)]);
                                      setMenu({ x: e.clientX, y: e.clientY });
                                    }}
                                    onPointerDown={(e) => startDrag(e, c, "move")}
                                  >
                                    {c.asset && media.has(c.asset) && (
                                      <img
                                        className="absolute pointer-events-none opacity-60 h-full max-w-none"
                                        src={media.get(c.asset)?.preview}
                                        alt=""
                                        style={{
                                          left: (-c.trim * scale) / (c.rate ?? 1),
                                          width: c.image
                                            ? "100%"
                                            : ((media.get(c.asset)?.seconds ?? 0) * zoom) / (c.rate ?? 1),
                                        }}
                                      />
                                    )}
                                    <i onPointerDown={(e) => startDrag(e, c, "left")} />
                                    <span className="relative truncate">{c.name || c.source || c.asset || c.text}</span>
                                    <i onPointerDown={(e) => startDrag(e, c, "right")} />
                                  </div>
                                ))}
                            </div>
                          </div>
                        ),
                      )}
                  {guide !== undefined && (
                    <div
                      className="rm-head"
                      style={{ transform: "translateX(" + guide * scale + "px)", background: "var(--ide-accent)" }}
                    />
                  )}
                  <div ref={head} className="rm-head" />
                </div>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
