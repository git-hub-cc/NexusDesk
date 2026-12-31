import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { currentFileDrag, fileDragKind, fileDropHighlight, useFileDropTarget } from "@/components/explorer/fileDrag";
import { watchExport, cancelExport, exportVideo, releaseService, createService, type Media, type NativeRow, type NativeText } from "./service";
import { NativeRows } from "./NativeRows";
import { EditorView } from "@codemirror/view";
import { isolateHistory, redo, undo as undoSource } from "@codemirror/commands";
import { timelineEdits } from "./source";
import { visualDraft } from "../code/syncEditorContent";
import { Transaction, type Text } from "@codemirror/state";
import { Properties } from "./Properties";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  flushEditorContent,
  flushPendingWrites,
  queueEditorContent,
  useWorkspaceStore,
  type Tab,
} from "@/stores/workspaceStore";
import { showError, showMessage } from "@/utils/dialogs";
import {
  moveText,
  snapText,
  type TextGuides,
  type TextPosition,
  patchLayer,
  validLayer,
  visibleLayers,
  type TextBox,
  type TextStyle,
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

function send(target: HTMLIFrameElement | null, data: unknown) {
  if (target?.src) target.contentWindow?.postMessage(data, new URL(target.src).origin);
}

export function RemotionEditor({
  tab,
  pane,
  active,
  sourceRef,
  nativeProject,
}: {
  tab: Tab;
  pane: Pane;
  active: boolean;
  sourceRef: React.RefObject<HTMLDivElement | null>;
  nativeProject: boolean;
}) {
  const [url, setUrl] = useState("");
  const [items, setItems] = useState<Info[]>([]);
  const [error, setError] = useState("");
  const [startupError, setStartupError] = useState("");
  const [installing, setInstalling] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(50);
  const [height, setHeight] = useState(58);
  const [ids, setIds] = useState<string[]>([]);
  const selected = ids[0];
  const [boxes, setBoxes] = useState<TextBox[]>([]);
  const [layerId, setLayerId] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [dockLeft, setDockLeft] = useState(false);
  const select = (id: string) => {
    setLayerId("");
    setInline(false);
    setIds(id ? [id] : []);
  };
  const [loop, setLoop] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [magnify, setMagnify] = useState(1);
  const [snap, setSnap] = useState(true);
  const [guide, setGuide] = useState<number>();
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [pinned, setPinned] = useState(false);
  const [view, setView] = useState({
    left: 0,
    width: 1200,
    top: 0,
    height: 600,
  });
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
  const propertyDraft = useRef<Timeline | null>(null);
  const mirrored = useRef<Text | null>(null);
  const lastMirror = useRef(0);
  const source = () => {
    const node = sourceRef.current?.querySelector<HTMLElement>(".cm-editor");
    return node && EditorView.findFromDOM(node);
  };
  const content = tab.content ?? "";
  const project = useMemo(() => nativeProject ? null : parseProject(content), [content, nativeProject]);
  const [composition, setComposition] = useState("");
  const [projectVersion, setProjectVersion] = useState("");
  const [nativeRows, setNativeRows] = useState<{
    rows: NativeRow[]; texts: Record<string, NativeText>; revision: string; version: string; id: string;
  }>();
  const [nativeTextHit, setNativeTextHit] = useState<{
    revision: string; index?: number; textId: string; source: NativeText;
  }>();
  const [nativeTextHost, setNativeTextHost] = useState<HTMLDivElement | null>(null);
  const nativeHover = useRef(0);
  const [nativeTextHint, setNativeTextHint] = useState<{ revision: string; left: number; top: number }>();
  const [nativeError, setNativeError] = useState("");
  const entryKey = "remotion.entry:" + tab.path;
  const [entry, setEntry] = useState(() => nativeProject ? localStorage.getItem(entryKey) ?? undefined : undefined);
  const [entries, setEntries] = useState<string[]>([]);
  const [activeEntry, setActiveEntry] = useState("");
  const [previewState, setPreviewState] = useState<"idle" | "running" | "stopped">("idle");
  const running = previewState === "running";
  useEffect(() => {
    if (active && (nativeProject || project) && previewState === "idle") setPreviewState("running");
  }, [active, project, previewState, nativeProject]);
  const [lastValid, setLastValid] = useState(project);
  useEffect(() => {
    if (project) setLastValid(project);
  }, [project]);
  const configured = (project ?? lastValid)?.timelines[0];
  const info = nativeProject
    ? items.find((item) => item.id === composition) ?? items[0]
    : configured ? items.find((item) => item.id === configured.id) : items[0];
  const saved = useMemo(() => info && (nativeProject ? { id: info.id, tracks: [] } : configured ?? initialTimeline(info)),
    [configured, info, nativeProject]);
  const editable = !!project && !tab.readOnly && !!info;
  const canInitialize = !nativeProject && !content.trim() && !tab.readOnly;
  const timeline = draft ?? saved;
  const frames = nativeProject ? info?.durationInFrames ?? 1 : timeline ? duration(timeline) : 1;
  const compositionId = info?.id;
  const scale = zoom / (info?.fps ?? 30);
  const selectedTrack = timeline?.tracks.find((t) => t.clips.some((c) => c.id === selected));
  const selectedClip = selectedTrack?.clips.find((c) => c.id === selected);
  const layers = selectedClip
    ? visibleLayers(
        selectedClip,
        items.find((item) => item.id === selectedClip.source),
      )
    : [];
  const layer = layers.find((item) => item.id === layerId);
  const locked = selectedTrack?.locked;
  const canShowProperties = selectedTrack?.kind === "video" && !locked;
  const textDrag = useRef<{
    box: TextBox;
    origin: TextPosition;
    pointer: number;
    x: number;
    y: number;
    ratio: number;
    moved: boolean;
  } | null>(null);
  const [guides, setGuides] = useState<TextGuides>({});
  const visibleBoxes = playing
    ? []
    : boxes.filter((box) =>
        timeline?.tracks.some(
          (t) => t.kind === "video" && !t.hidden && t.clips.some((c) => c.id === box.clip && c.opacity !== 0),
        ),
      );
  const activeBox = visibleBoxes.find((box) => box.clip === selected && box.id === layer?.id);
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
    const api = createService(tab.path, entry, () => {
      if (!disposed) setError("预览服务已停止");
    });
    service.current = api;
    service.current.start
      .then(([id, ready]) => {
        if (disposed) return stop(id);
        key = id;
        setReloading(false);
        setEntries(ready.entries ?? []);
        setActiveEntry(ready.entry ?? "");
        setUrl(ready.url);
      })
      .catch((reason) => {
        if (!disposed) {
          setReloading(false);
          setStartupError(String(reason));
        }
      });
    return () => {
      disposed = true;
      service.current = null;
      pending.clear();
      setMedia(new Map());
      if (key) releaseService(tab.path, api, () => stop(key));
    };
  }, [running, tab.path, restart, entry]);

  function reloadPreview() {
    setStartupError("");
    setError("");
    setItems([]);
    setProjectVersion("");
    setUrl("");
    setRestart((n) => n + 1);
  }

  async function installAndReload() {
    setInstalling(true);
    try {
      await invoke("remotion_install", { path: tab.path });
      setReloading(true);
      reloadPreview();
    } catch (reason) {
      setStartupError(String(reason));
    } finally {
      setInstalling(false);
    }
  }

  useEffect(() => {
    const api = service.current;
    if (!nativeProject || !api || !url || !compositionId || !projectVersion) return;
    let disposed = false;
    setNativeError("");
    void api.request({ action: "analyze", id: compositionId, duration: frames, version: projectVersion })
      .then(({ rows, texts, revision }) => {
        if (!disposed && rows && texts && revision) {
          setNativeRows({ rows, texts, revision, version: projectVersion, id: compositionId });
        }
      })
      .catch(reason => {
        if (!disposed) setNativeError(String(reason));
      });
    return () => { disposed = true; };
  }, [nativeProject, url, compositionId, frames, projectVersion]);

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
      const hit = data?.nativeTextHit;
      if (nativeProject && active && hit && hit.id === compositionId && hit.version === projectVersion &&
          nativeRows?.version === projectVersion && nativeRows.id === compositionId) {
        const textId = hit.text;
        const source = typeof textId === "string" && !tab.readOnly && Object.hasOwn(nativeRows.texts, textId)
          ? nativeRows.texts[textId] : undefined;
        if (source && hit.double === true) {
          const matches = nativeRows.rows.filter((row) => row.text?.id === textId);
          const row = matches.find((row) => Number.isInteger(hit.frame) && row.from <= hit.frame &&
            (row.end === null || row.end > hit.frame)) ?? matches.find((row) => row.dynamic);
          nativeHover.current++;
          setNativeTextHint(undefined);
          send(iframe.current, { action: "pause" });
          setNativeTextHit({ revision: nativeRows.revision, index: row?.index, textId, source });
        } else if (hit.double === false && hit.hover === nativeHover.current) {
          const player = iframe.current;
          const view = preview.current?.getBoundingClientRect();
          if (source && player && view && Number.isFinite(hit.anchor?.x) && Number.isFinite(hit.anchor?.y)) {
            const bounds = player.getBoundingClientRect();
            const left = bounds.left - view.left + hit.anchor.x * bounds.width / player.clientWidth;
            const top = bounds.top - view.top + hit.anchor.y * bounds.height / player.clientHeight;
            const revision = nativeRows.revision;
            setNativeTextHint((old) => old?.revision === revision && old.left === left && old.top === top
              ? old : { revision, left, top });
          } else {
            setNativeTextHint(undefined);
          }
        }
      }
      if (typeof data?.projectVersion === "string") setProjectVersion(data.projectVersion);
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
        setBoxes([]);
        setItems(
          data.items.map((item: Info) => ({
            ...item,
            textLayers: Array.isArray(item.textLayers) ? item.textLayers.filter(validLayer) : [],
          })),
        );
      }
      if (Array.isArray(data?.boxes))
        setBoxes(
          data.boxes.filter(
            (box: TextBox) =>
              box &&
              typeof box.id === "string" &&
              typeof box.clip === "string" &&
              (!box.matrix ||
                (Array.isArray(box.matrix) && box.matrix.length === 4 && box.matrix.every(Number.isFinite))) &&
              [box.left, box.top, box.width, box.height].every(Number.isFinite),
          ),
        );
      if (data?.rebuild) setRetry(true);
      if (data?.assetChanged) {
        loading.current.clear();
        setMedia(new Map());
      }
      if (data?.recovered) {
        setError("");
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
  }, [url, frames, info, scale, playing, progress, timeline, nativeProject, active, compositionId,
    projectVersion, nativeRows, tab.readOnly]);

  function clearNativeTextHint() {
    nativeHover.current++;
    setNativeTextHint(undefined);
  }

  function probeNativeText(clientX: number, clientY: number, double: boolean) {
    const player = iframe.current;
    if (!player || tab.readOnly || !active || nativeRows?.version !== projectVersion || nativeRows.id !== compositionId)
      return;
    const bounds = player.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    send(player, { nativeTextHit: {
      id: compositionId,
      version: projectVersion,
      x: (clientX - bounds.left) * player.clientWidth / bounds.width,
      y: (clientY - bounds.top) * player.clientHeight / bounds.height,
      double,
      hover: nativeHover.current,
    } });
  }

  useEffect(() => {
    if (!retry || progress || draft) return;
    const timeout = setTimeout(() => {
      resume.current = playing;
      setProjectVersion("");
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
      setView({
        left: node.scrollLeft,
        width: node.clientWidth,
        top: node.scrollTop,
        height: node.clientHeight,
      });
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
    if (!nativeProject || !url || !compositionId) return;
    send(iframe.current, {
      nativeComposition: compositionId,
      restore: { frame: frame.current, playing: resume.current },
    });
    resume.current = false;
  }, [nativeProject, url, compositionId]);
  useEffect(() => {
    if (nativeProject || !timeline || !info) return;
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
          if (old && !changed.length && JSON.stringify(old) === JSON.stringify(track)) return [];
          return [{ ...meta, clips: changed, order: clips.map((c) => c.id) }];
        });
        const order = next.tracks.map((t) => t.id);
        if (
          changes.length ||
          order.length !== previous.timeline.tracks.length ||
          order.some((id, i) => id !== previous.timeline.tracks[i].id)
        )
          send(iframe.current, { changes, order, duration: frames });
      } else {
        send(iframe.current, {
          timeline: next,
          restore: { frame: frame.current, playing: resume.current },
        });
        resume.current = false;
      }
      sent.current = { info, timeline: next };
    });
    return () => cancelAnimationFrame(animation);
  }, [timeline, frames, info, nativeProject]);

  useEffect(() => {
    drag.current = null;
    textDrag.current = null;
    setGuides({});
    mirrored.current = null;
    propertyDraft.current = null;
    setDraft(undefined);
    setGuide(undefined);
  }, [content]);

  function mirror(next: Timeline) {
    setDraft(next);
    if (!sourceRef.current?.offsetWidth || performance.now() - lastMirror.current < 100) return;
    lastMirror.current = performance.now();
    commit(next, true);
  }

  function cancelMirror() {
    const view = source();
    if (view && mirrored.current === view.state.doc) {
      undoSource(view);
      flushEditorContent();
    }
    mirrored.current = null;
  }

  function commit(next: Timeline, live = false) {
    if (!editable || !project || (!live && drag.current)) return;
    const view = source();
    if (!view || view.composing || view.state.readOnly) return;
    const text = view.state.doc.toString();
    const continuing = mirrored.current === view.state.doc;
    if (!continuing && text !== content.replace(/\r\n?/g, "\n")) {
      flushEditorContent();
      setError("源码已更改，请重新操作");
      return;
    }
    const base = continuing ? parseProject(text) : project;
    if (!base) return;
    const edits = timelineEdits(text, base, next);
    if (edits.length) {
      // 将同一手势的连续更新合并为一条 CodeMirror 撤销记录。
      view.dispatch({
        changes: edits.map(({ offset, length, content }) => ({
          from: offset,
          to: offset + length,
          insert: content,
        })),
        annotations: [
          visualDraft.of(true),
          continuing ? Transaction.userEvent.of("input.type.compose") : isolateHistory.of("before"),
        ],
      });
    } else if (!continuing) return;
    if (live) {
      mirrored.current = view.state.doc;
      return;
    }
    mirrored.current = null;
    view.dispatch({ annotations: isolateHistory.of("after") });
    queueEditorContent(tab.id, view.state.doc, pane);
    flushEditorContent();
  }
  function undo(forward = false) {
    const view = source();
    if (!view || tab.readOnly || drag.current || propertyDraft.current) return;
    (forward ? redo : undoSource)(view);
    flushEditorContent();
  }
  function finishProperty(cancel = false) {
    const next = propertyDraft.current;
    if (!next) return;
    propertyDraft.current = null;
    setDraft(undefined);
    if (cancel) cancelMirror();
    else commit(next);
  }
  function seek(value: number) {
    frame.current = Math.max(0, Math.min(frames - 1, Math.round(value)));
    send(iframe.current, { seek: frame.current });
  }
  function edit(fn: (clip: Clip) => Clip[], live = false) {
    if (!editable || !timeline || !selectedClip) return;
    const next = {
      ...timeline,
      tracks: timeline.tracks.map((t) => ({
        ...t,
        clips: t.locked ? t.clips : t.clips.flatMap((c) => (ids.includes(c.id) ? fn(c) : [c])),
      })),
    };
    if (live) {
      propertyDraft.current = next;
      mirror(next);
    } else commit(next);
  }
  function chooseLayer(id: string) {
    setSettings(false);
    setLayerId(id);
    setInline(false);
    setProperties(true);
    const target = layers.find((item) => item.id === id);
    if (!target) return;
    send(iframe.current, { action: "pause" });
    if (frame.current < target.from || frame.current >= target.end) seek(Math.min(target.from + 20, target.end - 1));
  }
  function updateLayer(patch?: Partial<TextStyle>, live = false) {
    if (layer) edit((clip) => [clip.id === selected ? patchLayer(clip, layer.id, patch) : clip], live);
  }
  function positionOf(clip: Clip, box: TextBox) {
    const style = clip.overrides?.[box.id];
    return { x: style?.x ?? 0, y: style?.y ?? 0 };
  }
  function dragText(e: PointerEvent) {
    const state = textDrag.current;
    if (!state || state.pointer !== e.pointerId || !info) return;
    let dx = e.clientX - state.x;
    let dy = e.clientY - state.y;
    if (!state.moved && Math.hypot(dx, dy) < 3) return;
    state.moved = true;
    if (e.shiftKey) {
      if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    const result = snapText(
      state.box,
      visibleBoxes,
      info,
      dx * state.ratio,
      dy * state.ratio,
      snap && !e.altKey ? 6 * state.ratio : -1,
    );
    if (e.shiftKey && !dx) {
      result.dx = 0;
      delete result.guides.x;
    }
    if (e.shiftKey && !dy) {
      result.dy = 0;
      delete result.guides.y;
    }
    setGuides(result.guides);
    updateLayer(moveText(state.origin, state.box, result.dx, result.dy), true);
  }
  function finishText(cancel = false) {
    const state = textDrag.current;
    if (!state) return;
    textDrag.current = null;
    setGuides({});
    if (state.moved) finishProperty(cancel);
  }
  function copySelection() {
    clipboard.current =
      timeline?.tracks
        .map((t) => ({
          ...t,
          clips: t.clips.filter((c) => ids.includes(c.id)),
        }))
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
      if (index < 0)
        index =
          tracks.push({
            id: crypto.randomUUID(),
            kind: source.kind,
            clips: [],
          }) - 1;
      const copies = source.clips.map((c) => {
        const id = crypto.randomUUID();
        added.push(id);
        return { ...c, id, from: c.from + offset };
      });
      tracks[index] = {
        ...tracks[index],
        clips: [...tracks[index].clips, ...copies],
      };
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
    commit({
      ...timeline,
      tracks: kind === "video" ? [track, ...timeline.tracks] : [...timeline.tracks, track],
    });
  }
  function update(track: Track) {
    if (timeline)
      commit({
        ...timeline,
        tracks: timeline.tracks.map((t) => (t.id === track.id ? track : t)),
      });
  }
  function startDrag(event: PointerEvent, clip: Clip, op: Operation, visual?: "position" | "scale") {
    if (!editable || !timeline || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    container.current?.focus();
    setMenu(undefined);
    setLayerId("");
    setInline(false);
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
    drag.current = {
      clip,
      op,
      visual,
      ids: group,
      y: event.clientY,
      base: timeline,
      x: event.clientX,
    };
  }
  function move(event: PointerEvent) {
    const d = drag.current;
    if (!d || !info) return;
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
      mirror(d.result);
      return;
    }
    const bounds = iframe.current!.getBoundingClientRect();
    const factor = Math.min(bounds.width / info.width, bounds.height / info.height);
    const clip =
      d.visual === "position"
        ? {
            ...d.clip,
            x: Math.round((d.clip.x ?? 0) + dx / factor),
            y: Math.round((d.clip.y ?? 0) + dy / factor),
          }
        : d.visual === "scale"
          ? {
              ...d.clip,
              scale: Math.max(0.01, (d.clip.scale ?? 1) * Math.exp((dx + dy) / 180)),
            }
          : adjustClip(d.clip, d.op, result.delta, limit);
    d.result = {
      ...d.base,
      tracks: d.base.tracks.map((t) => ({
        ...t,
        clips: t.clips.map((c) => (c.id === clip.id ? clip : c)),
      })),
    };
    mirror(d.result);
  }
  function finish(cancel = false) {
    if (!drag.current) return;
    setGuide(undefined);
    if (resume.current) send(iframe.current, { action: "play" });
    resume.current = false;
    const result = drag.current.result;
    drag.current = null;
    setDraft(undefined);
    if (cancel) cancelMirror();
    else if (result) commit(result);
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
    if (!editable || !timeline || !api || target.locked) return;
    try {
      const assets = relative
        ? [
            {
              asset: paths[0],
              ...(await api.request({ action: "inspect", asset: paths[0] })).media!,
            },
          ]
        : (await api.request({ action: "import", paths })).assets!;
      if (api !== service.current || !assets.length) return;
      if (source()?.state.doc.toString() !== content.replace(/\r\n?/g, "\n") || drag.current)
        throw Error("时间轴已变动，请重新添加素材");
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
        clips.push({
          id: crypto.randomUUID(),
          asset: item.asset,
          from,
          trim: 0,
          length,
          image: item.kind === "image",
        });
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
    if (!timeline || !api || !info || !project) return;
    try {
      const startFrame = Number(form.get("start")),
        endFrame = Number(form.get("end"));
      if (startFrame > endFrame) throw Error("结束帧不能早于起始帧");
      const output = await save({
        defaultPath: info.id + ".mp4",
        filters: [{ name: "MP4", extensions: ["mp4"] }],
      });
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
      onPointerDownCapture={(e) => {
        const input = document.activeElement;
        if (input instanceof HTMLTextAreaElement && input !== e.target && e.currentTarget.contains(input)) input.blur();
      }}
      onPointerDown={(e) => {
        useWorkspaceStore.getState().setFocusedPane(pane);
        if (!(e.target as HTMLElement).closest(".rm-menu")) setMenu(undefined);
      }}
      onKeyDown={(event) => {
        const key = event.key.toLowerCase();
        if (textDrag.current) {
          if (key === "escape") finishText(true);
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.ctrlKey && key === "s") {
          finishProperty();
          void flushPendingWrites().catch((reason) => showError(String(reason)));
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          (event.target instanceof HTMLInputElement &&
            !(event.target.type === "range" && event.ctrlKey && ["z", "y"].includes(key))) ||
          event.target instanceof HTMLSelectElement ||
          event.target instanceof HTMLTextAreaElement
        )
          return;
        if (nativeProject && ((event.ctrlKey && ["z", "y", "b", "d", "c", "v"].includes(key)) ||
          ["delete", "s"].includes(key))) return;
        if (event.ctrlKey && ["z", "y"].includes(key)) undo(key === "y" || event.shiftKey);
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
        else if (
          selectedClip &&
          !locked &&
          ["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key) &&
          timeline?.tracks.some((track) => track.kind === "video" && track.clips.includes(selectedClip))
        ) {
          const step = event.shiftKey ? 10 : 1;
          const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
          const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
          if (layer) {
            if (activeBox) updateLayer(moveText(positionOf(selectedClip, activeBox), activeBox, dx, dy));
          } else edit((clip) => [{ ...clip, x: (clip.x ?? 0) + dx, y: (clip.y ?? 0) + dy }]);
        } else if (key === "arrowleft" || key === "arrowright")
          seek(frame.current + (key === "arrowleft" ? -1 : 1) * (event.shiftKey ? 10 : 1));
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="workspace-toolbar flex gap-2 px-2 overflow-x-auto">
        <strong>Remotion</strong>
        {nativeProject && entries.length > 1 && (
          <select className="ide-control" aria-label="Remotion 入口" value={activeEntry} disabled={installing}
            onChange={(event) => {
              localStorage.setItem(entryKey, event.target.value);
              setStartupError("");
              setError("");
              setProjectVersion("");
              setItems([]);
              setUrl("");
              setEntry(event.target.value);
            }}>
            {entries.map((file) => <option key={file}>{file}</option>)}
          </select>
        )}
        {nativeProject && items.length > 1 && (
          <select className="ide-control" aria-label="预览合成" value={compositionId}
            onChange={(event) => {
              frame.current = 0;
              setComposition(event.target.value);
            }}>
            {items.map((item) => <option key={item.id}>{item.id}</option>)}
          </select>
        )}
        {info && (
          <span>
            {info.width} × {info.height} · {info.fps} FPS
          </span>
        )}
        <span className="ml-auto">{tab.readOnly ? "只读" : tab.saveError || (tab.isDirty ? "保存中…" : "已保存")}</span>
        {((info && project) || progress) &&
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
            disabled={!!progress || installing}
            onClick={() => {
              setPreviewState("stopped");
              setStartupError("");
              setReloading(false);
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
      {(installing || reloading) && (
        <div role="status" className="px-2">
          {installing ? "正在项目目录运行 npm i…" : "依赖安装完成，正在重新加载预览…"}
        </div>
      )}
      {startupError && (
        <div className="px-2 select-text overflow-auto">
          <div role="alert" className="text-ide-status-yellow whitespace-pre-wrap">{startupError}</div>
          <div className="flex flex-wrap gap-2">
            {!tab.readOnly && (
              <button className="ide-button" disabled={installing} onClick={() => void installAndReload()}>
                安装依赖并重新加载
              </button>
            )}
            {nativeProject && (
              <button className="ide-button" disabled={installing} onClick={() => {
                localStorage.removeItem(entryKey);
                setEntry(undefined);
                reloadPreview();
              }}>重试</button>
            )}
          </div>
        </div>
      )}
      {canInitialize ? (
        <button
          className="ide-button ide-button-primary m-auto"
          onClick={() => {
            const view = source();
            if (!view || view.state.readOnly || view.state.doc.toString().trim()) return;
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: JSON.stringify({ version: 1, timelines: [] }, null, 2),
              },
              annotations: isolateHistory.of("full"),
            });
            flushEditorContent();
          }}
        >
          初始化 Remotion 时间轴
        </button>
      ) : (
        !nativeProject && !project && (
          <div role="alert" className="text-ide-status-yellow px-2 whitespace-normal">
            时间轴格式无效，请切换到源码修复。
            {lastValid && "当前保留上次有效画面，已暂停编辑。"}
          </div>
        )
      )}
      {previewState === "stopped" && (nativeProject || project) && (
        <button className="ide-button ide-button-primary m-auto" onClick={() => setPreviewState("running")}>
          恢复预览
        </button>
      )}
      {running && (
        <>
          <div
            ref={preview}
            tabIndex={-1}
            className="rm-preview relative shrink-0 bg-black overflow-hidden"
            style={{ height: height + "%" }}
            onPointerMove={nativeProject ? (event) => {
              if (event.target === event.currentTarget) probeNativeText(event.clientX, event.clientY, false);
              else clearNativeTextHint();
            } : undefined}
            onPointerLeave={nativeProject ? clearNativeTextHint : undefined}
            onDoubleClick={nativeProject ? (event) => {
              if (event.target === event.currentTarget) probeNativeText(event.clientX, event.clientY, true);
            } : undefined}
            onClick={!nativeProject ? (event) => {
              if (event.target === event.currentTarget && selected) select("");
            } : undefined}
          >
            {!info && (
              <span className="absolute inset-0 bg-black text-white p-4 z-10">
                {items.length && configured ? "找不到配置中的合成，请检查时间轴 ID" : "正在加载项目…"}
              </span>
            )}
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
            {nativeProject && active && !tab.readOnly && nativeTextHint && nativeRows?.version === projectVersion &&
              nativeRows.id === compositionId && nativeTextHint.revision === nativeRows.revision && (
              <span
                className="rm-native-text-hint"
                style={{
                  left: `clamp(min(4rem, 50%), ${nativeTextHint.left}px, max(50%, 100% - 4rem))`,
                  top: `max(1.75rem, ${nativeTextHint.top}px)`,
                }}
              >双击可编辑文字</span>
            )}
            {nativeProject && (
              <div ref={setNativeTextHost} className="pointer-events-none absolute inset-x-0 bottom-0 z-10" />
            )}
            {editable && info && timeline && (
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
                          transform: `translate(-50%,-50%) scale(${c.scale ?? 1}) rotate(${c.rotation ?? 0}deg)`,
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
                            onChange={(e) => edit((v) => [v.id === c.id ? { ...v, text: e.target.value } : v], true)}
                            onBlur={() => {
                              finishProperty();
                              setInline(false);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") finishProperty(true);
                              if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
                            }}
                          />
                        )}
                      </div>
                    )),
                  )}
                {!playing &&
                  boxes.map((box) => {
                    const track = timeline.tracks.find((t) => t.clips.some((c) => c.id === box.clip));
                    const clip = track?.clips.find((c) => c.id === box.clip);
                    if (!clip || track?.locked || track?.hidden || track?.kind !== "video" || clip.opacity === 0)
                      return null;
                    const item = items.find((v) => v.id === clip.source)?.textLayers?.find((v) => v.id === box.id);
                    if (!item) return null;
                    const focused = selected === clip.id && layer?.id === item.id;
                    return (
                      <div
                        key={JSON.stringify([clip.id, item.id])}
                        className="rm-text-hit absolute"
                        data-selected={focused}
                        title={item.label + " · 拖动定位，Shift 锁轴，Alt 暂停吸附，双击编辑"}
                        style={{
                          left: (box.left / info.width) * 100 + "%",
                          top: (box.top / info.height) * 100 + "%",
                          width: (box.width / info.width) * 100 + "%",
                          height: (box.height / info.height) * 100 + "%",
                        }}
                        onPointerDown={(e) => {
                          if (e.button !== 0 || e.target !== e.currentTarget) return;
                          const width = e.currentTarget.parentElement!.getBoundingClientRect().width;
                          if (!width || textDrag.current) return;
                          container.current?.focus({ preventScroll: true });
                          e.currentTarget.setPointerCapture(e.pointerId);
                          textDrag.current = {
                            box,
                            origin: positionOf(clip, box),
                            pointer: e.pointerId,
                            x: e.clientX,
                            y: e.clientY,
                            ratio: info.width / width,
                            moved: false,
                          };
                          select(clip.id);
                          setLayerId(item.id);
                          setDockLeft(box.left + box.width / 2 > info.width * 0.6);
                          setProperties(true);
                        }}
                        onPointerMove={dragText}
                        onPointerUp={() => finishText()}
                        onPointerCancel={() => finishText(true)}
                        onLostPointerCapture={() => finishText(true)}
                        onDoubleClick={() => setInline(true)}
                      >
                        {focused && inline && (
                          <textarea
                            autoFocus
                            aria-label={item.label}
                            className="ide-control absolute inset-0 w-full h-full"
                            value={clip.overrides?.[item.id]?.text ?? item.text}
                            onFocus={(e) => e.target.select()}
                            onChange={(e) => updateLayer({ text: e.target.value }, true)}
                            onBlur={() => {
                              finishProperty();
                              setInline(false);
                            }}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === "Escape") finishProperty(true);
                              if (e.key === "Escape" || (e.key === "Enter" && !e.shiftKey)) {
                                e.preventDefault();
                                e.currentTarget.blur();
                              }
                            }}
                          />
                        )}
                      </div>
                    );
                  })}
                {guides.x !== undefined && (
                  <span
                    className="rm-text-guide inset-y-0 border-l"
                    style={{ left: (guides.x * 100) / info.width + "%" }}
                  />
                )}
                {guides.y !== undefined && (
                  <span
                    className="rm-text-guide inset-x-0 border-t"
                    style={{ top: (guides.y * 100) / info.height + "%" }}
                  />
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
            ) : (
              editable &&
              (properties || pinned) &&
              canShowProperties &&
              info &&
              selectedClip && (
                <Properties
                  key={selected}
                  clip={selectedClip}
                  info={items.find((item) => item.id === selectedClip.source) ?? info}
                  change={(patch, live) => edit((c) => [c.id === selected ? { ...c, ...patch } : c], live)}
                  layers={layers}
                  layer={layer}
                  dockLeft={!!layer && dockLeft}
                  choose={chooseLayer}
                  updateLayer={updateLayer}
                  pinned={pinned}
                  finish={finishProperty}
                  pin={() => setPinned(!pinned)}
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
          {timeline && info && (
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
                {!nativeProject && <>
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
                      tracks: [
                        {
                          id: crypto.randomUUID(),
                          kind: "video",
                          clips: [clip],
                        },
                        ...timeline.tracks,
                      ],
                    });
                    select(clip.id);
                    setProperties(true);
                    setSettings(false);
                  }}
                >
                  ＋文字
                </button>
                {!!layers.length && !locked && (
                  <button
                    aria-expanded={expanded}
                    onClick={() => {
                      setExpanded(!expanded);
                      if (!expanded)
                        requestAnimationFrame(() =>
                          viewport.current?.querySelector(".rm-layer-row")?.scrollIntoView({ block: "nearest" }),
                        );
                    }}
                  >
                    {expanded ? "▾" : "▸"} 文字图层 ({layers.length})
                  </button>
                )}
                <button disabled={!canShowProperties} onClick={() => setProperties(!properties)}>
                  属性
                </button>
                <button disabled={!selectedClip} onClick={() => edit((c) => splitClip(c, frame.current))}>
                  分割
                </button>
                <button disabled={!selectedClip} onClick={() => edit(() => [])}>
                  删除
                </button>
                <button disabled={!editable} onClick={() => undo()}>
                  撤销
                </button>
                <button disabled={!editable} onClick={() => undo(true)}>
                  重做
                </button>
                </>}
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
                  <button disabled={!canShowProperties} onClick={() => chooseLayer("")}>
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
                  style={{
                    width: "calc(var(--label) + " + Math.ceil(frames * scale + 80) + "px)",
                  }}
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
                  {nativeProject && (
                    nativeRows?.version === projectVersion && nativeRows.id === info.id && service.current ? (
                      <NativeRows
                        key={info.id}
                        data={nativeRows}
                        api={service.current}
                        pane={pane}
                        scale={scale}
                        seek={seek}
                        readOnly={tab.readOnly}
                        previewHit={nativeTextHit?.revision === nativeRows.revision ? nativeTextHit : undefined}
                        previewHost={nativeTextHost}
                      />
                    ) : (
                      <div role={nativeError ? "alert" : "status"} className="px-2">
                        {nativeError || "正在解析源码…"}
                      </div>
                    )
                  )}
                  {timeline.tracks.map((t, index) =>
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
                          <button aria-pressed={!!t.solo} title="独奏" onClick={() => update({ ...t, solo: !t.solo })}>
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
                                commit({
                                  ...timeline,
                                  tracks: timeline.tracks.filter((v) => v !== t),
                                })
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
                                onClick={(e) => {
                                  if (t.kind !== "video" || t.locked || e.ctrlKey || e.shiftKey) return;
                                  if (selected !== c.id) setIds([c.id, ...ids.filter((id) => id !== c.id)]);
                                  chooseLayer("");
                                }}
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
                  {expanded &&
                    editable &&
                    !locked &&
                    selectedClip &&
                    layers.map((item) => {
                      const text = selectedClip.overrides?.[item.id]?.text ?? item.text;
                      return (
                        <div className="rm-layer-row relative flex border-t border-ide-panel-border" key={item.id}>
                          <div className="rm-label">
                            <button
                              className="truncate"
                              aria-pressed={layer?.id === item.id}
                              onClick={() => chooseLayer(item.id)}
                            >
                              {item.label} · {text}
                            </button>
                          </div>
                          <div className="relative flex-1">
                            <button
                              className="rm-clip absolute truncate"
                              data-selected={layer?.id === item.id}
                              style={{
                                left: item.from * scale,
                                width: Math.max(3, (item.end - item.from) * scale),
                              }}
                              title={text}
                              onClick={() => chooseLayer(item.id)}
                            >
                              {text}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  {guide !== undefined && (
                    <div
                      className="rm-head"
                      style={{
                        transform: "translateX(" + guide * scale + "px)",
                        background: "var(--ide-accent)",
                      }}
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
