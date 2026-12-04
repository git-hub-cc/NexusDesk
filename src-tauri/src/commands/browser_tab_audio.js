(key, localSource) => {
  const context = new AudioContext({ sampleRate: 48000 });
  const processor = context.createScriptProcessor(4096, 2, 2);
  const selector = localSource === null
    ? "audio, video"
    : `[data-android-tab-audio="${CSS.escape(localSource)}"]`;
  const sources = new Map();
  let playing = false;
  let unavailable = false;
  // DevTools 绑定独立于 Tauri IPC，并且只接受一个字符串参数。
  const publish = window[key];
  const send = (kind, pcm = "") => publish(JSON.stringify({ kind, pcm }));
  let windowStart = performance.now();
  let lastPacket = null;
  let packetCount = 0;
  let maxGap = 0;

  function reportCapture() {
    const now = performance.now();
    publish(JSON.stringify({
      kind: "capture",
      windowMs: Math.round(now - windowStart),
      packets: packetCount,
      maxGapMs: Math.round(maxGap),
      sources: sources.size,
      running: context.state === "running",
      visible: !document.hidden,
    }));
    windowStart = now;
    packetCount = 0;
    maxGap = 0;
  }

  function detach(element, source) {
    source.node.disconnect();
    for (const track of source.stream.getTracks()) track.stop();
    if (source.mutedByApp) element.muted = source.originalMuted;
    sources.delete(element);
  }

  function scan() {
    const elements = new Set();
    function collect(doc) {
      for (const element of doc.querySelectorAll(selector)) {
        if (!element.paused && !element.ended && element.readyState >= 2) elements.add(element);
      }
      if (localSource === null) {
        for (const frame of doc.querySelectorAll("iframe")) {
          if (frame.contentDocument) collect(frame.contentDocument);
        }
      }
    }
    collect(document);
    for (const [element, source] of sources) {
      if (!elements.has(element) || source.url !== element.currentSrc || source.object !== element.srcObject) {
        detach(element, source);
      }
    }
    for (const element of elements) {
      if (sources.has(element) || !element.captureStream) continue;
      let stream;
      try {
        stream = element.captureStream();
        const tracks = stream.getAudioTracks();
        if (!tracks.length) {
          for (const track of stream.getTracks()) track.stop();
          continue;
        }
        const node = context.createMediaStreamSource(new MediaStream(tracks));
        node.connect(processor);
        sources.set(element, { stream, node, url: element.currentSrc, object: element.srcObject, originalMuted: element.muted });
      } catch {
        for (const track of stream?.getTracks() ?? []) track.stop();
      }
    }
    const failed = elements.size > 0 && [...elements].every(element => !sources.has(element));
    if (failed !== unavailable) {
      unavailable = failed;
      send(failed ? "unsupported" : "waiting");
    }
    if (playing && !sources.size) {
      playing = false;
      send("waiting");
    }
  }

  processor.onaudioprocess = ({ inputBuffer }) => {
    if (!sources.size) return;
    const left = inputBuffer.getChannelData(0);
    const right = inputBuffer.getChannelData(1);
    // 收到非静音采样后再切换输出，避免受限媒体在电脑上被静音。
    if (!playing && !left.some(sample => sample !== 0) && !right.some(sample => sample !== 0)) return;
    if (!playing) {
      playing = true;
      send("playing");
    }
    if (localSource !== null) {
      for (const [element, source] of sources) {
        if (source.mutedByApp) continue;
        source.mutedByApp = true;
        element.muted = true;
      }
    }
    const pcm = new Int16Array(left.length * 2);
    for (let i = 0; i < left.length; i++) {
      pcm[i * 2] = Math.max(-1, Math.min(1, left[i])) * 32767;
      pcm[i * 2 + 1] = Math.max(-1, Math.min(1, right[i])) * 32767;
    }
    send("pcm", btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))));
    const now = performance.now();
    if (lastPacket !== null) maxGap = Math.max(maxGap, now - lastPacket);
    lastPacket = now;
    packetCount++;
  };
  processor.connect(context.destination);
  function resume() {
    if (context.state === "suspended") void context.resume().catch(() => {});
  }
  function stop() {
    clearInterval(timer);
    clearInterval(diagnostics);
    window.removeEventListener("pagehide", onPageHide);
    document.removeEventListener("pointerdown", resume, true);
    document.removeEventListener("keydown", resume, true);
    for (const [element, source] of sources) detach(element, source);
    processor.disconnect();
    void context.close();
    delete window[stopKey];
  }
  function onPageHide() {
    send("ended");
    stop();
  }
  const stopKey = `${key}_stop`;
  window[stopKey] = stop;
  window.addEventListener("pagehide", onPageHide);
  document.addEventListener("pointerdown", resume, true);
  document.addEventListener("keydown", resume, true);
  const timer = setInterval(scan, 300);
  const diagnostics = setInterval(reportCapture, 5000);
  send("waiting");
  resume();
  scan();
}
