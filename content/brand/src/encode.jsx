import React, {createRef} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Player} from '@remotion/player';
import {ArrayBufferTarget, Muxer, StreamTarget} from 'mp4-muxer';
import {Promo} from './promo.jsx';

async function render() {
  const task = window.exporting;
  const {width=1920,height=1080,fps=30,frames=600,bitrate=10000000} = task || {};
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.setAttribute('content', 'drawable');
  const layer = document.createElement('div');
  layer.style.cssText = 'width:'+width+'px;height:'+height+'px';
  layer.setAttribute('drawable', '');
  canvas.append(layer);
  document.body.append(canvas);
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx.drawElementImage || !canvas.requestPaint) {
    throw new Error('当前 Edge 不支持 Canvas HTML 绘制');
  }
  const player = createRef();
  if (task) layer.append(document.getElementById('player'));
  else {
    const root = createRoot(layer);
    flushSync(() => root.render(
    <Player ref={player} component={Promo} compositionWidth={width}
      compositionHeight={height} durationInFrames={frames} fps={fps}
      style={{width, height}} />
    ));
  }
  await document.fonts.ready;
  let pending = Promise.resolve();
  const target = task ? new StreamTarget({
    chunked:true, chunkSize:512*1024,
    onData(bytes,position) {
      const data = bytes.toBase64();
      pending = pending.then(()=>window.writeChunk(data,position));
    },
  }) : new ArrayBufferTarget();
  const muxer = new Muxer({
    target, video: {codec: 'avc', width, height, frameRate: fps},
    fastStart: task ? false : 'in-memory',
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
    codec: 'avc1.640028', width, height, framerate: fps, bitrate,
    hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality',
    avc: {format: 'avc'},
  };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) {
    throw new Error('H.264 硬件编码不可用');
  }
  encoder.configure(config);
  const time = i => Math.round(i * 1000000 / fps);
  for (let i = 0; i < frames; i++) {
    if (task) {
      await window.readyFrame(i);
      await pending;
      if (window.failure) throw Error(window.failure);
    } else flushSync(() => player.current.seekTo(i));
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
    if (task) {
      if (i===0) await encoder.flush();
      if (i%10===0) await window.progress(i+1);
    } else if (i % 150 === 0) console.log(i, player.current.getCurrentFrame());
  }
  await encoder.flush();
  encoder.close();
  if (count !== frames) throw new Error('实际输出帧数 ' + count);
  muxer.finalize();
  if (task) {
    await pending;
    window.result = true;
    return;
  }
  const reader = new FileReader();
  reader.onload = () => { window.result = reader.result.split(',')[1]; };
  reader.readAsDataURL(new Blob([target.buffer]));
}

render().catch(error => { window.failure = error.stack; });
