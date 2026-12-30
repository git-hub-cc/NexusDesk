import {Muxer, StreamTarget} from 'mp4-muxer';

async function render() {
  const {width, height, fps, frames, bitrate} = window.exporting;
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
  layer.append(document.getElementById('player'));
  await document.fonts.ready;
  let pending = Promise.resolve();
  const target = new StreamTarget({
    chunked:true, chunkSize:512*1024,
    onData(bytes,position) {
      const data = bytes.toBase64();
      pending = pending.then(()=>window.writeChunk(data,position));
    },
  });
  const muxer = new Muxer({
    target, video: {codec: 'avc', width, height, frameRate: fps},
    fastStart: false,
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
    await window.readyFrame(i);
    await pending;
    if (window.failure) throw Error(window.failure);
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
    if (i === 0) await encoder.flush();
    if (i % 10 === 0) await window.progress(i + 1);
  }
  await encoder.flush();
  encoder.close();
  if (count !== frames) throw new Error('实际输出帧数 ' + count);
  muxer.finalize();
  await pending;
  window.result = true;
}

render().catch(error => { window.failure = error.stack; });
