import React, {createRef} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Player} from '@remotion/player';
import {ArrayBufferTarget, Muxer} from 'mp4-muxer';
import {Promo} from './promo.jsx';

async function render() {
  const width = 1920;
  const height = 1080;
  const fps = 30;
  const frames = 600;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.setAttribute('content', 'drawable');
  const layer = document.createElement('div');
  layer.style.cssText = 'width:1920px;height:1080px';
  layer.setAttribute('drawable', '');
  canvas.append(layer);
  document.body.append(canvas);
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx.drawElementImage || !canvas.requestPaint) {
    throw new Error('当前 Edge 不支持 Canvas HTML 绘制');
  }
  const player = createRef();
  const root = createRoot(layer);
  flushSync(() => root.render(
    <Player ref={player} component={Promo} compositionWidth={width}
      compositionHeight={height} durationInFrames={frames} fps={fps}
      style={{width, height}} />
  ));
  await document.fonts.ready;
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target, video: {codec: 'avc', width, height, frameRate: fps},
    fastStart: 'in-memory',
  });
  let count = 0;
  const encoder = new VideoEncoder({
    output(chunk, meta) {
      muxer.addVideoChunk(chunk, meta);
      count++;
    },
    error(error) { window.failure = String(error); },
  });
  const config = {
    codec: 'avc1.640028', width, height, framerate: fps, bitrate: 10000000,
    hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality',
    avc: {format: 'avc'},
  };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) {
    throw new Error('H.264 硬件编码不可用');
  }
  encoder.configure(config);
  const time = i => Math.round(i * 1000000 / fps);
  for (let i = 0; i < frames; i++) {
    flushSync(() => player.current.seekTo(i));
    // 等待浏览器完成当前帧的布局和绘制，再提交画布。
    await new Promise(resolve => {
      canvas.addEventListener('paint', resolve, {once: true});
      canvas.requestPaint();
    });
    ctx.drawElementImage(layer, 0, 0);
    const frame = new VideoFrame(canvas, {
      timestamp: time(i), duration: time(i + 1) - time(i),
    });
    encoder.encode(frame, {keyFrame: i % 150 === 0});
    frame.close();
    if (encoder.encodeQueueSize > 4) {
      await new Promise(resolve => encoder.addEventListener('dequeue', resolve, {once: true}));
    }
    if (i % 150 === 0) console.log(i, player.current.getCurrentFrame());
  }
  await encoder.flush();
  encoder.close();
  if (count !== frames) throw new Error('实际输出帧数 ' + count);
  muxer.finalize();
  const reader = new FileReader();
  reader.onload = () => { window.result = reader.result.split(',')[1]; };
  reader.readAsDataURL(new Blob([target.buffer]));
}

render().catch(error => { window.failure = error.stack; });
