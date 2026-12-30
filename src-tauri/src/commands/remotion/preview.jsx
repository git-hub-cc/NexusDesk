import React, {createRef} from 'react';
import * as Dom from 'react-dom';
import * as Client from 'react-dom/client';
import * as JSX from 'react/jsx-runtime';
import * as Remotion from 'remotion';
import {Player} from '@remotion/player';

const {Sequence, Audio, Video, staticFile} = Remotion;
const root = Client.createRoot(window.standardCode ? document.createElement('div') : document.getElementById('player'));
const registry = Client.createRoot(document.createElement('div'));
const ref = createRef();
const send = (data) => parent.postMessage(data, '*');
let compositions = [];
let draft = [];
let timeline;
let nativeId;
let version;
let displayedVersion;
let frame = 0;
let playing = false;
let controls = {loop: false, speed: 1, volume: 1};
let failed = false;
let assetVersion = 0;
let registered;
const report = (error) => {
  const message = String(error?.message ?? error);
  if (window.exporting) window.failure = message;
  else send({error: message});
};
function Composition(props) {
  draft.push(props);
  return null;
}
const Muted = React.createContext(false);
const withTrackMute = (Media) =>
  React.forwardRef(function TrackMedia(props, ref) {
    const muted = React.useContext(Muted);
    if (window.exporting && !muted && !props.muted) window.embeddedMedia = true;
    return <Media {...props} ref={ref} muted={muted || props.muted} />;
  });
window.shared = {
  react: React,
  'react-dom': Dom,
  'react-dom/client': Client,
  'react/jsx-runtime': JSX,
  remotion: {
    ...Remotion,
    Audio: withTrackMute(Audio),
    Video: withTrackMute(Video),
    Composition,
    Still: (props) => Composition({durationInFrames: 1, fps: 30, ...props}),
    Folder: ({children}) => children,
    registerRoot: (component) => {
      registered = component;
    },
  },
};

function Asset({clip, kind}) {
  const frame = Remotion.useCurrentFrame();
  const {fps} = Remotion.useVideoConfig();
  const {asset, rate = 1, trim, volume = 1, fadeIn = 0, fadeOut = 0, length} = clip;
  const src = staticFile(asset) + (assetVersion ? '?v=' + assetVersion : '');
  const style = {width: '100%', height: '100%', objectFit: 'contain'};
  if (clip.image) return <Remotion.Img src={src} style={style} />;
  if (window.exporting)
    return kind === 'audio' ? null : (
      <video src={src} muted preload="auto" style={style} data-time={(trim + frame * rate) / fps} />
    );
  const Media = kind === 'audio' ? Audio : Video;
  const gain =
    volume * (fadeIn ? Math.min(1, frame / fadeIn) : 1) * (fadeOut ? Math.min(1, (length - frame) / fadeOut) : 1);
  return <Media src={src} style={style} trimBefore={trim} playbackRate={rate} volume={gain} />;
}

function Scene({tracks}) {
  const solo = tracks.some((t) => t.solo);
  return [...tracks].reverse().map((track) =>
    track.clips.map((clip) => {
      const muted = track.muted || (solo && !track.solo);
      if (track.kind === 'audio' && muted) return null;
      const source = compositions.find((item) => item.id === clip.source);
      const Component = source?.component;
      const style = {
        opacity: track.hidden ? 0 : (clip.opacity ?? 1),
        transform: `translate(${clip.x ?? 0}px,${clip.y ?? 0}px) scale(${clip.scale ?? 1}) rotate(${clip.rotation ?? 0}deg)`,
      };
      return (
        <Sequence key={clip.id} from={clip.from} durationInFrames={clip.length} style={style}>
          {clip.text !== undefined ? (
            <Remotion.AbsoluteFill
              style={{
                alignItems: 'center',
                justifyContent: 'center',
                color: clip.color ?? 'white',
                fontFamily: clip.font,
                fontSize: clip.fontSize ?? 64,
              }}
            >
              {clip.text}
            </Remotion.AbsoluteFill>
          ) : Component ? (
            <Sequence from={-clip.trim} durationInFrames={clip.native ? clip.length : source.durationInFrames}>
              <Muted.Provider value={!!muted}>
                {Component.textLayers ? (
                  <div style={{display: 'contents'}} data-nexus-clip={clip.id}>
                    <Component {...source.defaultProps} {...clip.props} overrides={clip.overrides} />
                  </div>
                ) : <Component {...source.defaultProps} {...clip.props} />}
              </Muted.Provider>
            </Sequence>
          ) : clip.asset ? (
            <Asset clip={muted ? {...clip, volume: 0} : clip} kind={track.kind} />
          ) : null}
        </Sequence>
      );
    }),
  );
}

let measureRequest;
function measure() {
  if (window.exporting || window.standardCode || playing || measureRequest) return;
  measureRequest = requestAnimationFrame(() => {
    measureRequest = undefined;
    const info = compositions.find((item) => item.id === timeline?.id);
    if (!info || playing || !innerWidth || !innerHeight) return;
    const scale = Math.min(innerWidth / info.width, innerHeight / info.height);
    const boxes = [];
    for (const node of document.querySelectorAll('#player [data-nexus-text]')) {
      const clip = node.closest('[data-nexus-clip]')?.dataset.nexusClip;
      if (!clip) continue;
      const rect = (node.querySelector('[data-nexus-bounds]') ?? node).getBoundingClientRect();
      // 只保留从文字容器到播放器的线性变换，平移已包含在实测边界中。
      let matrix = new DOMMatrix();
      for (let el = node.parentElement; el && el.id !== 'player'; el = el.parentElement) {
        const transform = getComputedStyle(el).transform;
        if (transform !== 'none') matrix.preMultiplySelf(new DOMMatrix(transform));
      }
      boxes.push({
        clip, id: node.dataset.nexusText,
        matrix: [matrix.a, matrix.b, matrix.c, matrix.d].map((v) => v / scale),
        left: (rect.left - innerWidth / 2) / scale + info.width / 2,
        top: (rect.top - innerHeight / 2) / scale + info.height / 2,
        width: rect.width / scale, height: rect.height / scale,
      });
    }
    send({boxes});
  });
}
window.addEventListener('resize', measure);
document.fonts.addEventListener('loadingdone', measure);

function draw() {
  const info = compositions.find((item) => item.id === (nativeId ?? timeline?.id));
  if (!info) return;
  const duration = nativeId ? info.durationInFrames : timeline.duration;
  if (frame >= duration) ref.current?.seekTo(duration - 1);
  frame = Math.min(frame, duration - 1);
  if (failed) {
    Dom.flushSync(() => root.render(null));
    failed = false;
  }
  Dom.flushSync(() =>
    root.render(
      <Player
        acknowledgeRemotionLicense
        loop={controls.loop}
        playbackRate={controls.speed}
        ref={ref}
        component={nativeId ? info.component : Scene}
        inputProps={nativeId ? info.defaultProps ?? {} : {tracks: timeline.tracks}}
        durationInFrames={duration}
        compositionWidth={info.width}
        compositionHeight={info.height}
        fps={info.fps}
        initialFrame={frame}
        style={{width: '100vw', height: '100vh'}}
        errorFallback={({error}) => {
          failed = true;
          report(error);
          return null;
        }}
      />,
    ),
  );
  measure();
  const player = ref.current;
  if (player && player.getVolume() !== controls.volume) player.setVolume(controls.volume);
  if (!player || player.bound) return;
  player.bound = true;
  player.addEventListener('frameupdate', ({detail}) => { send({frame: (frame = detail.frame)}); measure(); });
  for (const event of ['play', 'pause', 'ended'])
    player.addEventListener(event, () => { send({playing: (playing = event === 'play')}); measure(); });
  if (playing) player.play();
}

window.addEventListener('message', ({source, data}) => {
  if (source !== parent) return;
  const player = ref.current;
  if (data.nativeTextHit) {
    const {id, version, x, y, double, hover} = data.nativeTextHit;
    if (id !== nativeId || version !== displayedVersion || failed) return;
    const target = document.elementFromPoint(x, y);
    const marker = '#player [data-nexus-source-text]';
    const caret = document.caretRangeFromPoint(x, y)?.startContainer;
    const textNode = caret?.nodeType === Node.TEXT_NODE ? caret.parentElement.closest(marker) : null;
    const node = textNode && target?.contains(textNode) ? textNode : target?.closest(marker);
    let rect;
    if (node) {
      const range = document.createRange();
      range.selectNodeContents(node);
      rect = Array.from(range.getClientRects()).find(({left, right, top, bottom}) =>
        x >= left && x < right && y >= top && y < bottom);
    }
    send({nativeTextHit: {
      id, version, double, hover, frame,
      text: rect ? node.dataset.nexusSourceText : undefined,
      anchor: rect ? {x: rect.left + rect.width / 2, y: rect.top} : undefined,
    }});
    return;
  }
  if (data.validateProps) {
    const {id, props, request} = data.validateProps;
    const item = compositions.find((c) => c.id === id);
    Promise.resolve()
      .then(async () => {
        if (!item) throw Error('合成已变更');
        const input = {...item.defaultProps, ...props};
        if (item.schema) {
          const result = await item.schema.safeParseAsync(input);
          if (!result.success) throw Error(result.error.message);
        }
        const metadata = await item.calculateMetadata?.({
          defaultProps: item.defaultProps ?? {},
          props: input,
          compositionId: id,
          abortSignal: new AbortController().signal,
          isRendering: false,
        });
        if (item !== compositions.find((c) => c.id === id)) return;
        const dimensions = {};
        for (const key of ['width', 'height', 'durationInFrames', 'fps']) {
          const value = metadata?.[key] ?? item[key];
          if (!Number.isFinite(value) || value <= 0 || (key !== 'fps' && !Number.isSafeInteger(value)))
            throw Error('合成参数无效 ' + key);
          dimensions[key] = value;
        }
        send({validated: request, id, props: metadata?.props ?? props, dimensions});
      })
      .catch((error) => send({validated: request, error: String(error.message)}));
    return;
  }
  if (data.controls) {
    controls = data.controls;
    if (timeline || nativeId) draw();
  }
  if (typeof data.nativeComposition === 'string') {
    const next = compositions.find((item) => item.id === data.nativeComposition);
    if (!next) return;
    timeline = undefined;
    nativeId = next.id;
    if (data.restore) frame = Math.max(0, Math.min(data.restore.frame, next.durationInFrames - 1));
    draw();
    if (data.restore) {
      ref.current?.seekTo(frame);
      if (data.restore.playing) ref.current?.play();
    }
    send({frame});
  }
  if (data.changes && timeline) {
    const tracks = new Map(timeline.tracks.map((t) => [t.id, t]));
    for (const {order, clips, ...track} of data.changes) {
      const byId = new Map([...(tracks.get(track.id)?.clips ?? []), ...clips].map((c) => [c.id, c]));
      tracks.set(track.id, {...track, clips: order.map((id) => byId.get(id))});
    }
    timeline = {...timeline, duration: data.duration, tracks: data.order.map((id) => tracks.get(id))};
    draw();
  }
  if (data.timeline) {
    nativeId = undefined;
    timeline = data.timeline;
    draw();
    if (data.restore?.playing) {
      ref.current?.seekTo(Math.min(data.restore.frame, timeline.duration - 1));
      ref.current?.play();
    } else if (data.restore && !playing) ref.current?.seekTo(Math.min(data.restore.frame, timeline.duration - 1));
  }
  if (data.seek != null) player?.seekTo(data.seek);
  if (data.action === 'toggle') player?.toggle();
  if (data.action === 'play') player?.play();
  if (data.action === 'pause') player?.pause();
});

function jsonDefaults(props) {
  try {
    return JSON.stringify(props ?? {}, null, 2);
  } catch {
    return undefined;
  }
}

async function replaceProject(change) {
  if (change.assetChanged) {
    assetVersion++;
    send(change);
    if (timeline || nativeId) draw();
    return;
  }
  if (change.rebuild) return send(change);
  if (change.cssOnly && compositions.length && !failed) {
    document.querySelector('#project-style')?.remove();
    send({recovered: true});
    if (change.css)
      document.head.append(
        Object.assign(document.createElement('link'), {
          id: 'project-style',
          rel: 'stylesheet',
          href: '/project.css?v=' + change.version,
        }),
      );
    displayedVersion = change.version;
    send({projectVersion: displayedVersion});
    return;
  }
  if (change.error) return report(change.error);
  version = change.version;
  const code = window.standardCode ?? (await (await fetch('/project.js?v=' + version)).text());
  if (version !== change.version) return;
  registered = null;
  draft = [];
  Function(code)();
  const Project = registered;
  if (!Project) throw Error('入口未调用 registerRoot');
  Dom.flushSync(() => registry.render(<Project key={version} />));
  if (!draft.length) throw Error('未找到 Composition');
  const items = await Promise.all(
    draft.map(async (item) => {
      const metadata = await item.calculateMetadata?.({
        defaultProps: item.defaultProps ?? {},
        props: item.defaultProps ?? {},
        compositionId: item.id,
        abortSignal: new AbortController().signal,
        isRendering: false,
      });
      const result = {...item, ...metadata, defaultProps: metadata?.props ?? item.defaultProps};
      if (!result.component && item.lazyComponent) result.component = (await item.lazyComponent()).default;
      if (
        !result.component ||
        ![result.width, result.height, result.fps, result.durationInFrames].every((x) => Number.isFinite(x) && x > 0)
      )
        throw Error('合成参数无效 ' + item.id);
      return result;
    }),
  );
  if (version !== change.version) return;
  if (window.refresh && !window.exporting) {
    window.refresh.performReactRefresh();
  }
  compositions = items;
  displayedVersion = change.version;
  document.querySelector('#project-style')?.remove();
  if (change.css)
    document.head.append(
      Object.assign(document.createElement('link'), {
        id: 'project-style',
        rel: 'stylesheet',
        href: '/project.css?v=' + version,
      }),
    );
  if (!window.exporting && !window.standardCode)
    send({
      projectVersion: change.version,
      items: items.map(({id, width, height, fps, durationInFrames, defaultProps, schema, component}) => ({
        textLayers: component.textLayers,
        id,
        width,
        height,
        fps,
        durationInFrames,
        schema: !!schema,
        defaults: jsonDefaults(defaultProps),
        props: Object.fromEntries(
          Object.entries(defaultProps ?? {}).filter(([, v]) => ['number', 'string', 'boolean'].includes(typeof v)),
        ),
      })),
    });
  if (nativeId) draw();
}
if (window.standardCode) {
  const task = window.standardTask;
  replaceProject({version: 1})
    .then(() => {
      if (task.css)
        document.head.append(Object.assign(document.createElement('link'), {rel: 'stylesheet', href: '/project.css'}));
      const Standard = () => (
        <Remotion.Composition
          id="NexusTimeline"
          component={Scene}
          defaultProps={{tracks: task.timeline.tracks}}
          width={task.info.width}
          height={task.info.height}
          fps={task.info.fps}
          durationInFrames={task.timeline.duration}
        />
      );
      Remotion.registerRoot(Standard);
    })
    .catch((error) => {
      throw error;
    });
} else if (window.exporting) {
  window.prepare = async (data) => {
    await replaceProject({version: 1, css: data.css});
    timeline = data.timeline;
    draw();
    window.seek = (i) => Dom.flushSync(() => ref.current.seekTo(i + (window.exporting.startFrame ?? 0)));
  };
} else {
  const events = new EventSource('/events' + location.pathname);
  events.onmessage = (event) => replaceProject(JSON.parse(event.data)).catch(report);
  events.onerror = () => report('预览连接已断开，请重新启动');
}
window.addEventListener('error', (event) => {
  // 浏览器会在下一帧继续派发尺寸通知，避免把它作为项目异常反馈到预览布局。
  if (
    event.error == null &&
    (event.message === 'ResizeObserver loop completed with undelivered notifications.' ||
      event.message === 'ResizeObserver loop limit exceeded')
  ) {
    event.preventDefault();
    return;
  }
  report(event.message);
});
