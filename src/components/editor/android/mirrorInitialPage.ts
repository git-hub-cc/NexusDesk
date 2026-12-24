const sampleWidth = 48;
const sampleHeight = 64;
const sampleIntervalMs = 120;
const inputWindowMs = 1500;
const regionSize = 4;
const changedPixelsPerRegion = 8;

type MirrorCanvas = HTMLCanvasElement | OffscreenCanvas;

function trackMirrorInitialPage(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  onChange: (initial: boolean) => void,
) {
  let source: MirrorCanvas | undefined;
  let initial: { width: number; height: number; pixels: Uint8ClampedArray } | undefined;
  let atInitialPage = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inputTimer: ReturnType<typeof setTimeout> | undefined;

  const sample = (canvas: MirrorCanvas) => {
    context.drawImage(canvas, 0, 0, sampleWidth, sampleHeight);
    return context.getImageData(0, 0, sampleWidth, sampleHeight).data;
  };

  const reset = () => {
    clearTimeout(timer);
    clearTimeout(inputTimer);
    timer = undefined;
    inputTimer = undefined;
    initial = undefined;
    atInitialPage = true;
    onChange(true);
  };

  return {
    beforeInput() {
      if (!source || !atInitialPage) return;
      // 在首页用输入前的画面作基准，并仅在输入后一段时间内检测离开首页。
      initial = { width: source.width, height: source.height, pixels: sample(source) };
      clearTimeout(inputTimer);
      inputTimer = setTimeout(() => { inputTimer = undefined; }, inputWindowMs);
    },
    drew(canvas: MirrorCanvas) {
      source = canvas;
      if (initial && (canvas.width !== initial.width || canvas.height !== initial.height)) reset();
      if (!initial || timer !== undefined) return;
      // 合并连续帧，同时保留动画结束后的最后一帧。
      timer = setTimeout(() => {
        timer = undefined;
        if (!source || !initial || (atInitialPage && inputTimer === undefined)) return;
        const matches = matchesInitialPage(sample(source), initial.pixels);
        if (matches !== atInitialPage) {
          atInitialPage = matches;
          onChange(matches);
        }
      }, sampleIntervalMs);
    },
    reset,
    stop() {
      clearTimeout(timer);
      clearTimeout(inputTimer);
    },
  };
}

function matchesInitialPage(pixels: Uint8ClampedArray, initial: Uint8ClampedArray) {
  const regionsAcross = sampleWidth / regionSize;
  const changed = new Uint8Array(regionsAcross * sampleHeight / regionSize);
  for (let pixel = 0; pixel < pixels.length / 4; pixel++) {
    const i = pixel * 4;
    const difference = Math.max(Math.abs(pixels[i] - initial[i]), Math.abs(pixels[i + 1] - initial[i + 1]),
      Math.abs(pixels[i + 2] - initial[i + 2]));
    if (difference > 16) {
      const column = Math.floor((pixel % sampleWidth) / regionSize);
      const row = Math.floor(pixel / (sampleWidth * regionSize));
      if (++changed[row * regionsAcross + column] >= changedPixelsPerRegion) return false;
    }
  }
  return true;
}

export function createMirrorInitialPageTracker(onChange: (initial: boolean) => void) {
  const sampleCanvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(sampleWidth, sampleHeight)
    : document.createElement("canvas");
  sampleCanvas.width = sampleWidth;
  sampleCanvas.height = sampleHeight;
  const context = sampleCanvas.getContext("2d", { willReadFrequently: true });
  return context && trackMirrorInitialPage(context, onChange);
}
