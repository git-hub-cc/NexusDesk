/* global window, document */
import {existsSync} from 'node:fs';
import {writeFile, readdir, mkdir, open, mkdtemp, copyFile, rename, rm} from 'node:fs/promises';
import {dirname, join, sep, extname, resolve} from 'node:path';
import {Buffer} from 'node:buffer';

async function readyFrame(i) {
  window.seek(i);
  if (
    document.querySelector(
      'audio[src]:not([src=""]):not([src^="data:"]),video[src]:not([data-time]):not([src^="data:"])',
    )
  )
    window.embeddedMedia = true;
  if (window.failure) throw Error(window.failure);
  const wait = async () => {
    await Promise.all([...document.images].map((img) => img.decode()));
    await Promise.all(
      [...document.querySelectorAll('video')].map(async (video) => {
        const loaded = () =>
          new Promise((accept, reject) => {
            const check = () => {
              if (video.error) return reject(Error('视频解码失败 ' + video.src));
              if (video.readyState >= 2 && !video.seeking) return accept();
              setTimeout(check, 5);
            };
            check();
          });
        await loaded();
        if (video.dataset.time) {
          const time = Math.min(Number(video.dataset.time), Math.max(0, video.duration - 0.001));
          if (Math.abs(video.currentTime - time) > 0.00001) video.currentTime = time;
          await loaded();
        }
      }),
    );
    await document.fonts.ready;
  };
  let timer;
  try {
    await Promise.race([
      wait(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('等待媒体解码超时')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function audioArgs(clips, fps, duration, start = 0, audioBitrate = 192) {
  const inputs = [],
    filters = [],
    labels = [];
  for (const [index, clip] of clips.entries()) {
    const {rate = 1, volume = 1, fadeIn = 0, fadeOut = 0, length, trim, from, file} = clip;
    inputs.push('-i', file);
    const fx = ['atrim=start=' + trim / fps + ':duration=' + (length * rate) / fps, 'asetpts=PTS-STARTPTS'];
    if (rate < 0.5 || rate > 2) fx.push('atempo=' + Math.sqrt(rate), 'atempo=' + Math.sqrt(rate));
    else if (rate !== 1) fx.push('atempo=' + rate);
    fx.push('aresample=48000', 'atrim=duration=' + length / fps, 'volume=' + volume);
    if (fadeIn) fx.push('afade=t=in:d=' + fadeIn / fps);
    if (fadeOut) fx.push('afade=t=out:st=' + Math.max(0, length - fadeOut) / fps + ':d=' + fadeOut / fps);
    fx.push('adelay=' + Math.round((from * 48000) / fps) + 'S:all=1');
    const label = '[a' + index + ']';
    filters.push('[' + (index + 1) + ':a:0]' + fx.join(',') + label);
    labels.push(label);
  }
  if (!labels.length) return ['-map', '0:v:0'];
  // 用定长静音轨决定混音终点，保留最后一个片段结束后的空白。
  filters.push('anullsrc=r=48000:cl=stereo:d=' + duration / fps + '[base]');
  filters.push(
    '[base]' +
      labels.join('') +
      'amix=inputs=' +
      (labels.length + 1) +
      ':duration=first:normalize=0,atrim=start=' +
      start / fps +
      ',asetpts=PTS-STARTPTS[mix]',
  );
  return [
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    '0:v:0',
    '-map',
    '[mix]',
    '-c:a',
    'aac',
    '-b:a',
    audioBitrate + 'k',
  ];
}

async function snapshotPublic(source, destination, signal, output) {
  await mkdir(destination, {recursive: true});
  if (!existsSync(source)) return;
  for (const entry of await readdir(source, {withFileTypes: true})) {
    signal.throwIfAborted();
    if (entry.name.startsWith('.nexus-render-') || entry.isSymbolicLink()) continue;
    const file = join(source, entry.name);
    const target = join(destination, entry.name);
    if (entry.isDirectory()) await snapshotPublic(file, target, signal, output);
    else if (entry.isFile() && resolve(file) !== resolve(output)) await copyFile(file, target);
  }
}

async function standardRender({
  require,
  info,
  timeline,
  scripts,
  snapshot,
  signal,
  dir,
  status,
  bitrate,
  audioBitrate,
  publicDir,
  video,
}) {
  const {bundle} = require('@remotion/bundler');
  const {renderMedia, selectComposition, makeCancelSignal} = require('@remotion/renderer');
  const {cancelSignal, cancel} = makeCancelSignal();
  const temp = await mkdtemp(resolve('.nexus-standard-'));
  signal.addEventListener('abort', cancel);
  try {
    status('正在准备 Remotion 标准导出');
    const entryPoint = join(temp, 'entry.jsx');
    const code = Buffer.from(snapshot.get('/project.js')).toString();
    const prefix =
      'window.standardCode=' +
      JSON.stringify(code) +
      ';window.standardTask=' +
      JSON.stringify({info, timeline, css: snapshot.has('/project.css')}) +
      ';';
    await writeFile(entryPoint, prefix + '\n' + scripts.preview);
    const serveUrl = await bundle({entryPoint, publicDir, outDir: join(dir, 'bundle'), enableCaching: false});
    for (const [path, bytes] of snapshot) {
      if (['/runtime.js', '/project.js'].includes(path)) continue;
      const file = join(serveUrl, path);
      await mkdir(dirname(file), {recursive: true});
      await writeFile(file, bytes);
    }
    signal.throwIfAborted();
    const browserExecutable = [
      process.env.REMOTION_BROWSER_EXECUTABLE,
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ].find((file) => file && existsSync(file));
    const composition = await selectComposition({serveUrl, id: 'NexusTimeline', browserExecutable});
    signal.throwIfAborted();
    await renderMedia({
      composition,
      serveUrl,
      browserExecutable,
      outputLocation: video,
      codec: 'h264',
      cancelSignal,
      audioBitrate: audioBitrate + 'k',
      videoBitrate: Math.round(bitrate / 1000) + 'k',
      concurrency: 2,
      onProgress: ({renderedFrames}) => status('Remotion ' + renderedFrames + '/' + timeline.duration + ' 帧'),
    });
  } finally {
    signal.removeEventListener('abort', cancel);
    await rm(temp, {recursive: true, force: true, maxRetries: 5});
  }
}

export async function render({data, address, require, media, scripts, snapshot, resources, signal, reply}) {
  const {info, timeline, output, bitrate, mode} = data;
  const {width, height, fps} = info;
  const {
    startFrame = 0,
    endFrame = timeline.duration - 1,
    audioBitrate = 192,
    outFps = fps,
    outWidth = width,
    outHeight = height,
  } = data;
  if (
    ![startFrame, endFrame, outWidth, outHeight].every(Number.isSafeInteger) ||
    startFrame < 0 ||
    endFrame < startFrame ||
    endFrame >= timeline.duration ||
    outWidth % 2 ||
    outHeight % 2 ||
    outWidth < 2 ||
    outHeight < 2 ||
    !(outFps > 0 && outFps <= 240)
  )
    throw Error('导出范围、尺寸或帧率无效');
  const frames = endFrame - startFrame + 1;
  const outputFrames = Math.max(1, Math.round((frames * outFps) / fps));
  if (!/\.mp4$/i.test(output) || width % 2 || height % 2) throw Error('请使用 MP4 文件名和偶数宽高');
  const dir = await mkdtemp(join(dirname(output), '.nexus-render-'));
  const video = join(dir, 'video.mp4');
  const result = join(dir, 'result.mp4');
  const status = (progress) => reply({progress});
  let browser;
  const stop = () => void browser?.close().catch(() => {});
  signal.addEventListener('abort', stop);
  try {
    for (const track of timeline.tracks)
      for (const clip of track.clips) {
        if (clip.asset && resolve(output).toLowerCase() === (await media.publicFile(clip.asset)).toLowerCase())
          throw Error('不能覆盖时间轴素材');
      }
    const publicDir = join(dir, 'public');
    await snapshotPublic(resolve('public'), publicDir, signal, output);
    const original = structuredClone(timeline);
    let standardSource = false;
    const standard = async () => {
      standardSource = true;
      await standardRender({
        require,
        info,
        timeline: original,
        scripts,
        snapshot,
        signal,
        dir,
        status,
        bitrate,
        audioBitrate,
        publicDir,
        video,
      });
    };
    const assets = new Map();
    const clips = [];
    const solo = timeline.tracks.some((t) => t.solo);
    if (mode !== 'standard') {
      for (const track of timeline.tracks) {
        for (const clip of track.clips) {
          if (!clip.asset) continue;
          signal.throwIfAborted();
          if (!assets.has(clip.asset)) {
            const file = join(publicDir, clip.asset);

            const {streams} = await media.probe(file, signal);
            assets.set(clip.asset, {file, audio: streams.some((s) => s.codec_type === 'audio')});
          }
          const item = assets.get(clip.asset);
          if (!track.muted && (!solo || track.solo) && item.audio && clip.volume !== 0)
            clips.push({...clip, file: item.file});
          clip.asset =
            new URL(address).pathname.slice(1) + '/media/' + assets.size + '-' + resources.size + extname(item.file);
          resources.set('/' + clip.asset, item.file);
        }
      }
      const {chromium} = require('playwright-core');
      browser = await chromium.launch({
        channel: 'msedge',
        args: [
          '--enable-gpu',
          '--enable-experimental-web-platform-features',
          '--disable-frame-rate-limit',
          '--disable-gpu-vsync',
        ],
      });
      signal.throwIfAborted();
      const page = await browser.newPage({viewport: {width, height}});
      const start = Date.now();
      let last = start;
      let encoding = 'GPU';
      const progress = (n) => {
        last = Date.now();
        const speed = (n * 1000) / Math.max(1, last - start);
        status(
          encoding +
            ' ' +
            n +
            '/' +
            frames +
            ' 帧 · ' +
            speed.toFixed(1) +
            ' FPS · 剩余 ' +
            Math.ceil((frames - n) / speed) +
            's',
        );
      };
      await page.exposeFunction('progress', progress);
      await page.route(new URL(address).origin + '/**', async (route) => {
        const path = decodeURIComponent(new URL(route.request().url()).pathname);
        if (snapshot.has(path))
          return route.fulfill({
            body: Buffer.from(snapshot.get(path)),
            contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : undefined,
          });
        if (path !== new URL(address).pathname && !resources.has(path)) {
          const file = resolve(publicDir, '.' + path);
          if (!file.startsWith(publicDir + sep) || !existsSync(file)) return route.abort();
          const key = new URL(address).pathname + '/static' + path;
          resources.set(key, file);
          return route.continue({url: new URL(address).origin + key.split('/').map(encodeURIComponent).join('/')});
        }
        return route.continue();
      });
      await page.addInitScript(
        (task) => {
          window.exporting = task;
        },
        {width, height, fps, frames, bitrate, startFrame},
      );
      async function prepare() {
        await page.goto(address);
        await page.evaluate(({timeline, css}) => window.prepare({timeline, css}), {
          timeline,
          css: snapshot.has('/project.css'),
        });
        await page.evaluate('window.readyFrame=' + readyFrame.toString());
        await page.evaluate(async (count) => {
          for (let i = 0; i < Math.min(3, count); i++) await window.readyFrame(i);
        }, frames);
      }
      let gpu = false;
      if (mode === 'gpu') {
        try {
          const session = await browser.newBrowserCDPSession();
          const {gpu: device} = await session.send('SystemInfo.getInfo');
          for (const key of ['2d_canvas', 'gpu_compositing', 'video_encode']) {
            if (!device.featureStatus[key]?.startsWith('enabled')) throw Error('GPU 功能不可用 ' + key);
          }
          status('GPU · ' + device.devices[0].deviceString);
          const bundle = await require('esbuild').build({
            stdin: {contents: scripts.encoder, loader: 'jsx', resolveDir: process.cwd()},
            bundle: true,
            write: false,
            define: {'process.env.NODE_ENV': '"production"'},
            plugins: [
              {
                name: 'timeline',
                setup(builder) {
                  builder.onResolve({filter: /^\.\/promo\.jsx$/}, () => ({path: 'promo', namespace: 'timeline'}));
                  builder.onLoad({filter: /.*/, namespace: 'timeline'}, () => ({contents: 'export const Promo=null;'}));
                },
              },
            ],
          });
          await prepare();
          const handle = await open(video, 'w');
          try {
            await page.exposeFunction('writeChunk', async (data, offset) => {
              const bytes = Buffer.from(data, 'base64');
              let written = 0;
              while (written < bytes.length)
                written += (await handle.write(bytes, written, bytes.length - written, offset + written)).bytesWritten;
            });
            await page.addScriptTag({content: bundle.outputFiles[0].text});
            last = Date.now();
            while (true) {
              const state = await page.evaluate(() => ({done: window.result, error: window.failure}));
              if (state.error) throw Error(state.error);
              if (state.done) break;
              if (Date.now() - last > 60000) throw Error('GPU 编码超时');
              await page.waitForTimeout(100);
            }
            gpu = true;
          } finally {
            await handle.close();
          }
        } catch (error) {
          signal.throwIfAborted();
          status('切换软件编码 · ' + error.message.split('\n')[0]);
        }
      }
      if (!gpu) {
        encoding = '软件';
        await prepare();
        async function* screenshots() {
          for (let i = 0; i < frames; i++) {
            signal.throwIfAborted();
            await page.evaluate((n) => window.readyFrame(n), i);
            yield await page.screenshot();
            if (i % 10 === 0) progress(i + 1);
          }
        }
        await media.run(
          'ffmpeg',
          [
            '-y',
            '-f',
            'image2pipe',
            '-framerate',
            String(fps),
            '-i',
            'pipe:0',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-b:v',
            String(bitrate),
            video,
          ],
          signal,
          screenshots(),
        );
      }
      const embedded = await page.evaluate(() => !!window.embeddedMedia);
      await browser.close();
      if (embedded) await standard();
      else {
        status('正在混音和封装');
        await media.run(
          'ffmpeg',
          [
            '-i',
            video,
            ...audioArgs(clips, fps, endFrame + 1, startFrame, audioBitrate),
            '-c:v',
            'copy',
            '-t',
            String(frames / fps),
            '-movflags',
            '+faststart',
            result,
          ],
          signal,
        );
      }
    } else await standard();
    let final = result;
    if (
      standardSource &&
      startFrame === 0 &&
      frames === timeline.duration &&
      outFps === fps &&
      width === outWidth &&
      height === outHeight
    )
      final = video;
    else if (outFps !== fps || outWidth !== width || outHeight !== height || standardSource) {
      final = join(dir, 'output.mp4');
      status('正在转换输出尺寸和帧率');
      await media.run(
        'ffmpeg',
        [
          '-i',
          standardSource ? video : result,
          ...(standardSource ? ['-ss', String(startFrame / fps)] : []),
          '-t',
          String(outputFrames / outFps),
          '-vf',
          'scale=' + outWidth + ':' + outHeight + ',fps=' + outFps + ',tpad=stop_mode=clone:stop_duration=1',
          '-c:v',
          'libx264',
          '-b:v',
          String(bitrate),
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          audioBitrate + 'k',
          '-movflags',
          '+faststart',
          final,
        ],
        signal,
      );
    }
    const {streams} = await media.probe(final, signal);
    if (
      !streams.some((s) => s.codec_type === 'video' && Number(s.nb_frames) === outputFrames) ||
      (clips.length &&
        !streams.some(
          (s) => s.codec_type === 'audio' && Math.abs(Number(s.duration) - outputFrames / outFps) <= 1 / outFps + 0.001,
        ))
    ) {
      throw Error('导出帧数或音轨时长校验失败 ' + JSON.stringify(streams));
    }
    signal.throwIfAborted();
    await rename(final, output);
  } finally {
    signal.removeEventListener('abort', stop);
    await browser?.close().catch(() => {});
    await rm(dir, {recursive: true, force: true, maxRetries: 5});
  }
}
