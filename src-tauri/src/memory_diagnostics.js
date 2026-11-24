(() => {
  const memory = performance.memory;
  const media = Array.from(document.querySelectorAll('video, audio'));
  return {
    visibility: document.visibilityState,
    heapUsedBytes: memory?.usedJSHeapSize ?? null,
    heapTotalBytes: memory?.totalJSHeapSize ?? null,
    mediaCount: media.length,
    media: media.slice(0, 16).map(element => {
      const quality = element.getVideoPlaybackQuality?.();
      return {
        kind: element.tagName, paused: element.paused, ended: element.ended,
        readyState: element.readyState, networkState: element.networkState,
        currentTime: element.currentTime, duration: Number.isFinite(element.duration) ? element.duration : null,
        width: element.videoWidth, height: element.videoHeight,
        bufferedRanges: element.buffered.length,
        bufferedEnd: element.buffered.length ? element.buffered.end(element.buffered.length - 1) : null,
        totalFrames: quality?.totalVideoFrames, droppedFrames: quality?.droppedVideoFrames,
      };
    }),
  };
})();
