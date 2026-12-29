export type TextStyle = {
  x?: number;
  y?: number;
  text: string;
  fontSize: number;
  fontWeight: number;
  color: string;
};
export type TextLayer = TextStyle & {
  id: string;
  label: string;
  from: number;
  end: number;
};
export type TextBox = {
  clip: string;
  id: string;
  matrix?: number[];
  left: number;
  top: number;
  width: number;
  height: number;
};

export type TextPosition = { x: number; y: number };
export type TextGuides = Partial<TextPosition>;

// 把画布上的位移换算为文字所在容器的局部坐标，保留父级缩放和旋转。
export function moveText(origin: TextPosition, box: TextBox, dx: number, dy: number) {
  const [a, b, c, d] = box.matrix ?? [1, 0, 0, 1];
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < 1e-8) return origin;
  return {
    x: Math.round((origin.x + (dx * d - dy * c) / determinant) * 100) / 100,
    y: Math.round((origin.y + (dy * a - dx * b) / determinant) * 100) / 100,
  };
}

export function snapText(
  box: TextBox,
  peers: TextBox[],
  canvas: Pick<Info, "width" | "height">,
  dx: number,
  dy: number,
  threshold: number,
) {
  const guides: TextGuides = {};
  function axis(key: "x" | "y", delta: number) {
    const start = key === "x" ? "left" : "top";
    const size = key === "x" ? "width" : "height";
    let best = Infinity;
    function compare(anchor: number, target: number) {
      const correction = target - (box[start] + delta + box[size] * anchor);
      if (Math.abs(correction) <= threshold && Math.abs(correction) < Math.abs(best)) {
        best = correction;
        guides[key] = target;
      }
    }
    for (const anchor of [0.5, 0, 1]) compare(anchor, canvas[size] * anchor);
    for (const peer of peers) {
      if (peer.clip === box.clip && peer.id === box.id) continue;
      compare(0.5, peer[start] + peer[size] / 2);
      for (const edge of [0, 1]) {
        compare(edge, peer[start]);
        compare(edge, peer[start] + peer[size]);
      }
    }
    return Number.isFinite(best) ? delta + best : delta;
  }
  return { dx: axis("x", dx), dy: axis("y", dy), guides };
}

function validStyle(style: Partial<TextStyle>) {
  return (
    style &&
    typeof style === "object" &&
    !Array.isArray(style) &&
    [style.x, style.y].every((value) => value === undefined || Number.isFinite(value)) &&
    (style.text === undefined || typeof style.text === "string") &&
    (style.color === undefined || (typeof style.color === "string" && /^#[a-f0-9]{6}$/i.test(style.color))) &&
    [style.fontSize, style.fontWeight].every(
      (v, i) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= (i ? 1000 : 2000)),
    )
  );
}

export function validLayer(layer: TextLayer) {
  return (
    validStyle(layer) &&
    typeof layer.id === "string" &&
    !!layer.id &&
    typeof layer.label === "string" &&
    typeof layer.text === "string" &&
    layer.color !== undefined &&
    layer.fontSize !== undefined &&
    layer.fontWeight !== undefined &&
    Number.isSafeInteger(layer.from) &&
    Number.isSafeInteger(layer.end) &&
    layer.from >= 0 &&
    layer.end > layer.from
  );
}

export function visibleLayers(clip: Clip, info?: Info) {
  return (info?.textLayers ?? []).flatMap((layer) => {
    const from = Math.max(0, layer.from - clip.trim);
    const end = Math.min(clip.length, layer.end - clip.trim);
    return end > from ? [{ ...layer, from: clip.from + from, end: clip.from + end }] : [];
  });
}

export function patchLayer(clip: Clip, id: string, patch?: Partial<TextStyle>): Clip {
  const overrides = { ...clip.overrides };
  if (patch) overrides[id] = { ...overrides[id], ...patch };
  else delete overrides[id];
  return {
    ...clip,
    overrides: Object.keys(overrides).length ? overrides : undefined,
  };
}

type Props = Record<string, string | number | boolean>;
export type Info = {
  id: string;
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
  props?: Props;
  textLayers?: TextLayer[];
  schema?: boolean;
  defaults?: string;
};
export type Clip = {
  id: string;
  from: number;
  trim: number;
  length: number;
  source?: string;
  overrides?: Record<string, Partial<TextStyle>>;
  native?: boolean;
  asset?: string;
  name?: string;
  image?: boolean;
  rate?: number;
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
  x?: number;
  y?: number;
  scale?: number;
  rotation?: number;
  opacity?: number;
  props?: Props;
  text?: string;
  font?: string;
  color?: string;
  fontSize?: number;
};
export type Track = {
  id: string;
  kind: "video" | "audio";
  muted?: boolean;
  hidden?: boolean;
  locked?: boolean;
  solo?: boolean;
  clips: Clip[];
};
export type Timeline = { id: string; tracks: Track[] };
export type Project = { version: 1; timelines: Timeline[] };
export type Operation = "left" | "right" | "move";

export function parseProject(text: string): Project | null {
  try {
    const project: Project = JSON.parse(text);
    if (
      project.version === 1 &&
      project.timelines.every(
        (t) =>
          typeof t.id === "string" &&
          t.tracks.every(
            (track) =>
              ["video", "audio"].includes(track.kind) &&
              typeof track.id === "string" &&
              track.clips.every(
                (c) =>
                  typeof c.id === "string" &&
                  [c.from, c.trim, c.length].every(Number.isSafeInteger) &&
                  [c.x, c.y, c.scale, c.rotation, c.opacity, c.volume, c.rate, c.fadeIn, c.fadeOut].every(
                    (v) => v === undefined || Number.isFinite(v),
                  ) &&
                  (c.rate ?? 1) >= 0.25 &&
                  (c.rate ?? 1) <= 4 &&
                  (c.volume ?? 1) >= 0 &&
                  (c.volume ?? 1) <= 1 &&
                  (c.overrides === undefined ||
                    (c.overrides !== null &&
                      typeof c.overrides === "object" &&
                      !Array.isArray(c.overrides) &&
                      Object.values(c.overrides).every(validStyle))) &&
                  (c.name === undefined || typeof c.name === "string") &&
                  (c.text === undefined || typeof c.text === "string") &&
                  (c.asset === undefined || typeof c.asset === "string") &&
                  (c.source === undefined || typeof c.source === "string") &&
                  (c.opacity ?? 1) >= 0 &&
                  (c.opacity ?? 1) <= 1 &&
                  (c.scale ?? 1) > 0 &&
                  c.from >= 0 &&
                  c.trim >= 0 &&
                  c.length > 0 &&
                  (typeof c.source === "string" || typeof c.asset === "string" || typeof c.text === "string"),
              ),
          ),
      )
    )
      return project;
  } catch {
    return null;
  }
  return null;
}

export function initialTimeline(info: Info): Timeline {
  return {
    id: info.id,
    tracks: [
      {
        id: "picture",
        kind: "video",
        clips: [
          {
            id: "original",
            source: info.id,
            from: 0,
            trim: 0,
            length: info.durationInFrames,
          },
        ],
      },
      { id: "sound", kind: "audio", clips: [] },
    ],
  };
}

export function duration(timeline: Timeline) {
  return timeline.tracks.reduce(
    (end, track) => track.clips.reduce((last, clip) => Math.max(last, clip.from + clip.length), end),
    1,
  );
}

export function splitClip(clip: Clip, frame: number): Clip[] {
  const offset = frame - clip.from;
  if (offset <= 0 || offset >= clip.length) return [clip];
  return [
    { ...clip, length: offset },
    {
      ...clip,
      id: crypto.randomUUID(),
      from: frame,
      trim: clip.trim + Math.round(offset * (clip.rate ?? 1)),
      length: clip.length - offset,
    },
  ];
}

export function adjustClip(clip: Clip, op: Operation, delta: number, limit: number): Clip {
  if (op === "move") return { ...clip, from: Math.max(0, clip.from + delta) };
  const rate = clip.rate ?? 1;
  if (op === "right")
    return {
      ...clip,
      length: Math.max(1, Math.min(Math.ceil((limit - clip.trim) / rate), clip.length + delta)),
    };
  // 左侧裁剪同时改变素材入点，保留右端对应的源帧。
  const offset = Math.max(-clip.from, -Math.floor(clip.trim / rate), Math.min(delta, clip.length - 1));
  return {
    ...clip,
    from: clip.from + offset,
    trim: clip.trim + Math.round(offset * rate),
    length: clip.length - offset,
  };
}

export function timecode(frame: number, fps: number) {
  const seconds = Math.floor(frame / fps);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, Math.floor(frame - seconds * fps)]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export function snapDelta(
  timeline: Timeline,
  ids: string[],
  op: Operation,
  delta: number,
  fps: number,
  scale: number,
  frame: number,
) {
  const points = [0, frame];
  const edges: number[] = [];
  for (const track of timeline.tracks)
    for (const clip of track.clips) {
      if (!ids.includes(clip.id)) points.push(clip.from, clip.from + clip.length);
      else {
        if (op !== "right") edges.push(clip.from + delta);
        if (op !== "left") edges.push(clip.from + clip.length + delta);
      }
    }
  let best = Infinity;
  let guide: number | undefined;
  for (const edge of edges) {
    const tick = Math.round(Math.round(edge / fps) * fps);
    for (const point of [...points, tick]) {
      if (Math.abs(point - edge) < Math.abs(best) && Math.abs(point - edge) * scale <= 6) {
        best = point - edge;
        guide = point;
      }
    }
  }
  return { delta: guide === undefined ? delta : delta + best, guide };
}

export function moveClips(base: Timeline, ids: string[], delta: number, target?: string): Timeline {
  const moved = base.tracks.flatMap((t) => (t.locked ? [] : t.clips.filter((c) => ids.includes(c.id))));
  const shift = Math.max(delta, -Math.min(...moved.map((c) => c.from)));
  const destination = base.tracks.find((t) => t.id === target && !t.locked);
  const transfer =
    destination && base.tracks.every((t) => t.kind === destination.kind || !t.clips.some((c) => moved.includes(c)));
  return {
    ...base,
    tracks: base.tracks.map((t) => {
      const clips = t.clips.filter((c) => !moved.includes(c));
      const incoming = moved.filter((c) => (transfer ? t === destination : t.clips.includes(c)));
      return {
        ...t,
        clips: [...clips, ...incoming.map((c) => ({ ...c, from: c.from + shift }))],
      };
    }),
  };
}
