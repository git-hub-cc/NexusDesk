import { storedNumber, useGlobalPreference } from "@/hooks/usePersistentState";
import { parentPath, samePath } from "@/utils/paths";
import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { fsApi } from "@/utils/api";
import { imageUrl } from "@/utils/assets";
import { imagePreviewScale } from "@/features/media/utils/imagePreview";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { ArrowUpRight, Circle, CircleDot, Minus, Pencil, RectangleHorizontal, Spline, Square, ZoomIn, ZoomOut } from "lucide-react";

type Tool = "move" | "mark" | "mosaic" | "crop";
type MarkShape = "brush" | "line" | "curve" | "rectangle" | "ellipse" | "circle" | "arrow" | "rounded-rectangle";
type Point = { x: number; y: number };
type CurveDraft = { before: ImageData; start: Point; end: Point; color: string; width: number };

const markShapes: { id: MarkShape; label: string; icon: typeof Pencil }[] = [
  { id: "brush", label: "画笔", icon: Pencil },
  { id: "line", label: "直线", icon: Minus },
  { id: "curve", label: "曲线", icon: Spline },
  { id: "rectangle", label: "矩形", icon: Square },
  { id: "ellipse", label: "椭圆形", icon: Circle },
  { id: "circle", label: "圆形", icon: CircleDot },
  { id: "arrow", label: "箭头", icon: ArrowUpRight },
  { id: "rounded-rectangle", label: "圆角矩形", icon: RectangleHorizontal }
];

const zoomScale = (scale: number, direction: number) =>
  Math.max(0.000001, Math.min(1000, scale * Math.pow(1.2, direction)));

export function ImageEditor({ path, sourceContent, sourceUrl }: { path: string; sourceContent?: string; sourceUrl?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [tool, setTool] = useGlobalPreference<Tool>("nexusdesk.image.tool", value => value === "mark" || value === "mosaic" || value === "crop" ? value : "move");
  const [markShape, setMarkShape] = useGlobalPreference<MarkShape>("nexusdesk.image.markShape", value => markShapes.some(shape => shape.id === value) ? value as MarkShape : "brush");
  const [color, setColor] = useGlobalPreference("nexusdesk.image.color", value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "#ff3434");
  const [width, setWidth] = useGlobalPreference("nexusdesk.image.width", value => Math.round(storedNumber(value, 6, 1, 40)));
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [curveDraftActive, setCurveDraftActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [size, setSize] = useState("");
  const [scale, setScale] = useState(1);
  const [imgSize, setImgSize] = useState({ w: 0, h: 0 });
  const [vectorUrl, setVectorUrl] = useState("");
  const showVector = !!vectorUrl && !dirty && tool === "move";
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !imgSize.w || !imgSize.h) return;
    let panelDragging = false;
    const fit = () => {
      if (panelDragging) return;
      // 预览区域每侧留有 32px 内边距。
      const width = container.clientWidth - 64;
      const height = container.clientHeight - 64;
      if (width <= 0 || height <= 0) return;
      setScale(imagePreviewScale(imgSize.w, imgSize.h, width, height));
      container.scrollLeft = 0;
      container.scrollTop = 0;
    };
    const onPanelDrag = (event: Event) => {
      panelDragging = (event as CustomEvent<boolean>).detail;
      if (!panelDragging) fit();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(container, { box: "border-box" });
    window.addEventListener("terminal-panel-drag", onPanelDrag);
    return () => {
      observer.disconnect();
      window.removeEventListener("terminal-panel-drag", onPanelDrag);
    };
  }, [imgSize.w, imgSize.h]);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      if (!ready || busy || event.deltaY === 0) return;
      event.preventDefault();
      setScale(scale => zoomScale(scale, event.deltaY < 0 ? 1 : -1));
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [ready, busy]);
  const history = useRef<ImageData[]>([]);
  const future = useRef<ImageData[]>([]);
  const [historySize, setHistorySize] = useState({ undo: 0, redo: 0 });
  const updateHistorySize = () => setHistorySize({ undo: history.current.length, redo: future.current.length });
  const curveDraft = useRef<CurveDraft | null>(null);
  const drag = useRef<{
    x: number; y: number;
    lastX: number; lastY: number;
    before?: ImageData;
    curvePhase?: "line" | "bend";
    curveStart?: Point;
    curveEnd?: Point;
    curveT?: number;
    curveColor?: string;
    curveWidth?: number;
    startX?: number; startY?: number;
    startScrollX?: number; startScrollY?: number;
  } | null>(null);

  const updateSize = () => {
    const c = canvasRef.current!;
    setSize(`${c.width} × ${c.height}`);
    setImgSize({ w: c.width, h: c.height });
  };

  useEffect(() => {
    setReady(false); setError(""); setDirty(false); setSize(""); setScale(1); setImgSize({ w: 0, h: 0 }); setVectorUrl("");
    history.current = [];
    future.current = [];
    updateHistorySize();
    drag.current = null;
    curveDraft.current = null;
    setCurveDraftActive(false);
    let cancelled = false;
    let objectUrl: string | undefined;
      void (async () => {
        const source = sourceContent === undefined
          ? sourceUrl ?? imageUrl(path)
          : (objectUrl = URL.createObjectURL(new Blob([sourceContent], { type: "image/svg+xml" })));
        if (cancelled) return;
        const image = new Image();
        // 资源 URL 与编辑器不同源，需请求 CORS 权限，
        // 以允许绘画、马赛克、裁剪和导出时读取像素。
        image.crossOrigin = "anonymous";
        image.src = source;
        await image.decode();
        if (cancelled) return;
        // SVG 预览保持为矢量图像，画布仅用于
        // 位图编辑和导出，不作为 SVG 缩放的图像来源。
        if (/\.svg$/i.test(path)) setVectorUrl(source);
        const canvas = canvasRef.current!;
        canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
        canvas.getContext("2d")!.drawImage(image, 0, 0);
        setReady(true); updateSize();
      })().catch(e => { if (!cancelled) setError(`图片加载失败：${String(e)}`); });
    return () => {
      cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, sourceContent, sourceUrl]);

  const publishDraft = () => {
    // 像素保留在本地画布，撤销快照保留在 history.current 中。
    const store = useWorkspaceStore.getState();
    const matches = (tab: typeof store.leftTabs[number]) => samePath(tab.path, path) && !tab.revision && tab.diff === undefined;
    if ([...store.leftTabs, ...store.rightTabs].some(tab => matches(tab) && !tab.isDirty)) {
      const update = (tabs: typeof store.leftTabs) => tabs.map(tab => matches(tab) && !tab.isDirty ? { ...tab, isDirty: true } : tab);
      useWorkspaceStore.setState({ leftTabs: update(store.leftTabs), rightTabs: update(store.rightTabs) });
    }
    setDirty(true);
  };

  const remember = (before?: ImageData) => {
    const c = canvasRef.current!;
    history.current.push(before ?? c.getContext("2d")!.getImageData(0, 0, c.width, c.height));
    // 限制大型照片的撤销内存占用。
    let bytes = history.current.reduce((total, item) => total + item.data.byteLength, 0);
    while (history.current.length > 1 && (bytes > 128 * 1024 * 1024 || history.current.length > 20)) bytes -= history.current.shift()!.data.byteLength;
    future.current = [];
    updateHistorySize();
    setDirty(true);
  };

  const restore = (data: ImageData) => {
    const c = canvasRef.current!; c.width = data.width; c.height = data.height;
    c.getContext("2d")!.putImageData(data, 0, 0); updateSize();
  };

  const drawCurve = (ctx: CanvasRenderingContext2D, start: Point, end: Point, control?: Point, strokeColor = color, strokeWidth = width) => {
    ctx.strokeStyle = strokeColor; ctx.lineWidth = strokeWidth; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(start.x, start.y);
    if (control) ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
    else ctx.lineTo(end.x, end.y);
    ctx.stroke();
  };

  const clearCurveDraft = () => {
    const draft = curveDraft.current;
    if (!draft) return;
    restore(draft.before);
    curveDraft.current = null;
    setCurveDraftActive(false);
  };

  const changeHistory = (redo: boolean) => {
    if (!ready || busy || drag.current) return;
    if (curveDraft.current) { clearCurveDraft(); return; }
    const source = redo ? future.current : history.current;
    const destination = redo ? history.current : future.current;
    if (!source.length) return;
    const c = canvasRef.current!;
    destination.push(c.getContext("2d")!.getImageData(0, 0, c.width, c.height));
    restore(source.pop()!);
    updateHistorySize();
    publishDraft();
  };

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!, rect = c.getBoundingClientRect();
    return { x: Math.max(0, Math.min(c.width, (event.clientX - rect.left) * c.width / rect.width)), y: Math.max(0, Math.min(c.height, (event.clientY - rect.top) * c.height / rect.height)) };
  };

  const drawMarkShape = (ctx: CanvasRenderingContext2D, shape: MarkShape, start: Point, end: Point) => {
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = width; ctx.lineCap = "round"; ctx.lineJoin = "round";
    const dx = end.x - start.x, dy = end.y - start.y;
    if (shape === "line") {
      ctx.beginPath(); ctx.moveTo(start.x, start.y); ctx.lineTo(end.x, end.y); ctx.stroke();
    } else if (shape === "arrow") {
      const angle = Math.atan2(dy, dx), headLength = Math.max(12, width * 3);
      ctx.beginPath(); ctx.moveTo(start.x, start.y); ctx.lineTo(end.x, end.y);
      ctx.lineTo(end.x - headLength * Math.cos(angle - Math.PI / 6), end.y - headLength * Math.sin(angle - Math.PI / 6));
      ctx.moveTo(end.x, end.y);
      ctx.lineTo(end.x - headLength * Math.cos(angle + Math.PI / 6), end.y - headLength * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    } else if (shape === "circle") {
      const diameter = Math.max(Math.abs(dx), Math.abs(dy));
      const endX = start.x + Math.sign(dx || 1) * diameter, endY = start.y + Math.sign(dy || 1) * diameter;
      const left = Math.min(start.x, endX), top = Math.min(start.y, endY);
      ctx.beginPath(); ctx.ellipse(left + diameter / 2, top + diameter / 2, diameter / 2, diameter / 2, 0, 0, Math.PI * 2); ctx.stroke();
    } else if (shape === "ellipse") {
      ctx.beginPath(); ctx.ellipse(start.x + dx / 2, start.y + dy / 2, Math.abs(dx) / 2, Math.abs(dy) / 2, 0, 0, Math.PI * 2); ctx.stroke();
    } else if (shape === "rectangle") {
      ctx.strokeRect(start.x, start.y, dx, dy);
    } else if (shape === "rounded-rectangle") {
      const left = Math.min(start.x, end.x), top = Math.min(start.y, end.y);
      const right = Math.max(start.x, end.x), bottom = Math.max(start.y, end.y);
      const radius = Math.min(14, (right - left) / 4, (bottom - top) / 4);
      ctx.beginPath(); ctx.moveTo(left + radius, top); ctx.lineTo(right - radius, top);
      ctx.quadraticCurveTo(right, top, right, top + radius); ctx.lineTo(right, bottom - radius);
      ctx.quadraticCurveTo(right, bottom, right - radius, bottom); ctx.lineTo(left + radius, bottom);
      ctx.quadraticCurveTo(left, bottom, left, bottom - radius); ctx.lineTo(left, top + radius);
      ctx.quadraticCurveTo(left, top, left + radius, top); ctx.closePath(); ctx.stroke();
    }
  };

  const move = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current; if (!d) return;
    if (tool === "move") {
      // 修复：增加对 startY 和 startScrollY 的 undefined 检查
      if (containerRef.current && d.startX !== undefined && d.startScrollX !== undefined && d.startY !== undefined && d.startScrollY !== undefined) {
        containerRef.current.scrollLeft = d.startScrollX - (event.clientX - d.startX);
        containerRef.current.scrollTop = d.startScrollY - (event.clientY - d.startY);
      }
      return;
    }
    const c = canvasRef.current!, ctx = c.getContext("2d")!, p = point(event);
    if (tool === "mark") {
      if (markShape === "curve") {
        if (!d.before) return;
        ctx.putImageData(d.before, 0, 0);
        if (d.curvePhase === "bend" && d.curveStart && d.curveEnd && d.curveT !== undefined) {
          const factor = 2 * d.curveT * (1 - d.curveT);
          const offsetX = p.x - d.x, offsetY = p.y - d.y;
          const control = {
            x: (d.curveStart.x + d.curveEnd.x) / 2 + offsetX / factor,
            y: (d.curveStart.y + d.curveEnd.y) / 2 + offsetY / factor
          };
          drawCurve(ctx, d.curveStart, d.curveEnd, control, d.curveColor, d.curveWidth);
        } else drawCurve(ctx, d, p);
      } else if (markShape === "brush") {
        ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = "round"; ctx.lineJoin = "round";
        ctx.beginPath(); ctx.moveTo(d.lastX, d.lastY); ctx.lineTo(p.x, p.y); ctx.stroke();
      } else {
        if (!d.before) return;
        ctx.putImageData(d.before, 0, 0);
        drawMarkShape(ctx, markShape, d, p);
      }
    } else if (d.before) {
      ctx.putImageData(d.before, 0, 0);
      const x = Math.floor(Math.min(d.x, p.x)), y = Math.floor(Math.min(d.y, p.y));
      const w = Math.floor(Math.abs(p.x - d.x)), h = Math.floor(Math.abs(p.y - d.y));
      if (tool === "crop") {
        ctx.strokeStyle = getComputedStyle(ctx.canvas).getPropertyValue("--ide-link").trim();
        ctx.lineWidth = 2;
        ctx.strokeRect(x, y, w, h);
      }
      else if (w && h) {
        const small = document.createElement("canvas");
        small.width = Math.max(1, Math.ceil(w / 16)); small.height = Math.max(1, Math.ceil(h / 16));
        small.getContext("2d")!.drawImage(c, x, y, w, h, 0, 0, small.width, small.height);
        ctx.imageSmoothingEnabled = false; ctx.drawImage(small, x, y, w, h); ctx.imageSmoothingEnabled = true;
      }
    }
    d.lastX = p.x; d.lastY = p.y;
  };

  const finish = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current; if (!d) return;
    if (tool === "move") {
      drag.current = null;
      return;
    }
    move(event); drag.current = null;
    const p = point(event), c = canvasRef.current!, ctx = c.getContext("2d")!;
    if (tool === "mark" && markShape === "curve" && d.before) {
      if (d.curvePhase === "line") {
        if (Math.hypot(p.x - d.x, p.y - d.y) < 2) { restore(d.before); return; }
        curveDraft.current = { before: d.before, start: { x: d.x, y: d.y }, end: p, color, width };
        setCurveDraftActive(true);
        return;
      }
      if (d.curvePhase === "bend") {
        if (Math.hypot(p.x - d.x, p.y - d.y) < 1) {
          setCurveDraftActive(true);
          return;
        }
        curveDraft.current = null;
        setCurveDraftActive(false);
        remember(d.before);
        publishDraft();
        return;
      }
    }
    if (tool === "crop" && d.before) {
      ctx.putImageData(d.before, 0, 0);
      const w = Math.floor(Math.abs(p.x - d.x)), h = Math.floor(Math.abs(p.y - d.y));
      if (w < 2 || h < 2) return;
      const result = ctx.getImageData(Math.floor(Math.min(p.x, d.x)), Math.floor(Math.min(p.y, d.y)), w, h);
      remember(d.before); restore(result);
    } else if (d.before) remember(d.before);
    publishDraft();
  };

  const rotate = () => {
    const c = canvasRef.current!, copy = document.createElement("canvas");
    copy.width = c.width; copy.height = c.height; copy.getContext("2d")!.drawImage(c, 0, 0);
    remember(); c.width = copy.height; c.height = copy.width;
    const ctx = c.getContext("2d")!; ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(copy, 0, 0); ctx.resetTransform(); updateSize(); publishDraft();
  };

  const persist = async (asCopy: boolean) => {
    clearCurveDraft();
    setBusy(true); setError("");
    try {
      const supported = /\.(png|jpe?g|webp)$/i.test(path);
      const target = asCopy || !supported ? await save({ defaultPath: path.replace(/\.[^.]+$/, "") + "-edited.png", filters: [{ name: "PNG 图片", extensions: ["png"] }] }) : path;
      if (!target) return;
      if (!/\.(png|jpe?g|webp)$/i.test(target)) throw new Error("请使用 PNG、JPEG 或 WebP 扩展名保存编辑后的图片");
      const mime = /\.jpe?g$/i.test(target) ? "image/jpeg" : /\.webp$/i.test(target) ? "image/webp" : "image/png";
      const blob = await new Promise<Blob>((resolve, reject) => canvasRef.current!.toBlob(b => b ? resolve(b) : reject(new Error("图片编码失败")), mime, 0.95));
      await fsApi.writeBinaryFile(target, Array.from(new Uint8Array(await blob.arrayBuffer())));
      window.dispatchEvent(new Event("nexusdesk:image-saved"));
      await useWorkspaceStore.getState().loadDirectory(parentPath(target), false, true);
      if (target === path) {
        setDirty(false);
        const update = (tabs: ReturnType<typeof useWorkspaceStore.getState>["leftTabs"]) => tabs.map(tab => samePath(tab.path, path) && !tab.revision && tab.diff === undefined ? { ...tab, isDirty: false } : tab);
        useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
      }
    } catch (e) { setError(`保存失败：${String(e)}`); }
    finally { setBusy(false); }
  };

  return <div className="image-editor absolute inset-0 flex flex-col bg-ide-bg outline-none" onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "z") {
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, [contenteditable='true']")) return;
      event.preventDefault(); event.stopPropagation();
      changeHistory(event.shiftKey);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); event.stopPropagation(); if (ready && !busy) void persist(false); }
  }} tabIndex={0}>
    {/* 强制工具栏靠左对齐，避免宽度变化导致按钮跳动 */}
    <div className="workspace-toolbar workspace-toolbar-scroll markdown-toolbar workspace-toolbar-start gap-2" role="toolbar" aria-label="图片编辑工具">
      {([ ["move", "移动"], ["mark", "标记"], ["mosaic", "马赛克"], ["crop", "裁剪"] ] as const).map(([id, label]) => <button key={id} disabled={!ready || busy} aria-pressed={tool === id} onClick={() => { if (id !== "mark") clearCurveDraft(); setTool(id); }}>{label}</button>)}
      <input aria-label="标记颜色" type="color" value={color} onChange={e => setColor(e.target.value)} />
      <input aria-label="画笔宽度" type="range" min="1" max="40" value={width} onChange={e => setWidth(Number(e.target.value))} className="w-20" />
      <button disabled={!ready || busy} onClick={() => { clearCurveDraft(); rotate(); }}>旋转 90°</button>
      <button disabled={!ready || !historySize.undo || busy} title="撤销 (Ctrl+Z)" onClick={() => changeHistory(false)}>撤销</button>
      <button disabled={!ready || !historySize.redo || busy} title="恢复 (Ctrl+Shift+Z)" onClick={() => changeHistory(true)}>恢复</button>
      <button disabled={!ready || busy || !dirty} onClick={() => void persist(false)}>保存{dirty ? " *" : ""}</button>
      <button disabled={!ready || busy} onClick={() => void persist(true)}>另存为 PNG</button>

      <div className="flex shrink-0 items-center gap-1 ml-2 border-l border-ide-panel-border pl-2">
        <button className="ide-compact-icon-button" disabled={!ready || busy} onClick={() => setScale(s => zoomScale(s, -1))} title="缩小"><ZoomOut size={14} /></button>
        <button type="button" disabled={!ready || busy} className="min-w-[7ch] shrink-0 justify-center whitespace-nowrap text-ui-sm/4 text-ide-link tabular-nums enabled:hover:text-ide-link disabled:text-ide-text-secondary" title="双击恢复 100%" aria-label={`缩放比例 ${Math.round(scale * 100)}%，双击恢复 100%`} onDoubleClick={() => setScale(1)}>{Math.round(scale * 100)}%</button>
        <button className="ide-compact-icon-button" disabled={!ready || busy} onClick={() => setScale(s => zoomScale(s, 1))} title="放大"><ZoomIn size={14} /></button>
      </div>

      <span className="text-ui-sm/4 text-ide-text-secondary ml-auto">{size} · {tool === "move" ? "拖动以平移图片" : tool === "mark" && markShape === "curve" ? curveDraftActive ? "再按住直线拖动弯曲，松开完成" : "先拖动画出直线，再拖动直线调整弯曲" : tool === "mark" ? `拖动绘制${markShapes.find(shape => shape.id === markShape)?.label ?? "标记"}` : "拖动选择区域"}</span>
    </div>
    {tool === "mark" && <div className="workspace-toolbar workspace-toolbar-scroll markdown-toolbar workspace-toolbar-start gap-1" role="toolbar" aria-label="标记方式">
      {markShapes.map(({ id, label, icon: Icon }) => <button key={id} type="button" disabled={!ready || busy} aria-pressed={markShape === id} title={label} onClick={() => { if (id !== markShape) clearCurveDraft(); setMarkShape(id); }}><Icon size={14} />{label}</button>)}
    </div>}
    {error && <div role="alert" className="p-2 text-ide-status-red text-ui-sm/4">{error}</div>}

    {/* 使用深色背景，并利用 flex 完美居中 Canvas */}
    <div ref={containerRef} className="flex-1 min-h-0 min-w-0 overflow-auto bg-ide-surface-active" onPointerDown={event => event.currentTarget.parentElement?.focus()}>
      <div className="min-h-full min-w-full w-max flex items-center justify-center p-8">
        {!ready && !error && <div role="status" className="text-ui-title text-ide-text-secondary">图片加载中…</div>}
        <div className="relative shrink-0" style={{ display: ready ? "block" : "none" }}>
        {showVector && <img src={vectorUrl} alt="SVG 矢量预览" draggable={false}
          className="image-transparency-grid absolute inset-0 max-w-none pointer-events-none shadow-dialog"
          style={{ width: imgSize.w * scale, height: imgSize.h * scale }} />}
        <canvas
            ref={canvasRef}
            aria-label="图片编辑画布"
            className="image-transparency-grid max-w-none shadow-dialog touch-none"
            style={{
              display: ready ? "block" : "none",
              opacity: showVector ? 0 : 1,
              cursor: tool === "move" ? "grab" : "crosshair",
              width: imgSize.w ? imgSize.w * scale : undefined,
              height: imgSize.h ? imgSize.h * scale : undefined
            }}
            onPointerDown={event => {
              if (!ready || busy || event.button !== 0) return;
              event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);

              if (tool === "move") {
                drag.current = {
                  x: 0, y: 0, lastX: 0, lastY: 0,
                  startX: event.clientX, startY: event.clientY,
                  startScrollX: containerRef.current?.scrollLeft || 0,
                  startScrollY: containerRef.current?.scrollTop || 0
                };
                return;
              }

              const p = point(event), c = event.currentTarget;
              const draft = tool === "mark" && markShape === "curve" ? curveDraft.current : null;
              if (draft) {
                const dx = draft.end.x - draft.start.x, dy = draft.end.y - draft.start.y;
                const lengthSquared = dx * dx + dy * dy;
                const projected = ((p.x - draft.start.x) * dx + (p.y - draft.start.y) * dy) / lengthSquared;
                drag.current = {
                  ...p, lastX: p.x, lastY: p.y, before: draft.before, curvePhase: "bend",
                  curveStart: draft.start, curveEnd: draft.end,
                  curveT: Math.max(0.15, Math.min(0.85, projected)),
                  curveColor: draft.color, curveWidth: draft.width
                };
                return;
              }
              drag.current = {
                ...p, lastX: p.x, lastY: p.y,
                before: c.getContext("2d")!.getImageData(0, 0, c.width, c.height),
                curvePhase: tool === "mark" && markShape === "curve" ? "line" : undefined
              };
              if (tool === "mark" && markShape === "brush") { const ctx = c.getContext("2d")!; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(p.x, p.y, width / 2, 0, Math.PI * 2); ctx.fill(); }
            }}
            onPointerMove={move}
            onPointerUp={finish}
            onPointerCancel={() => {
              if (drag.current) {
                const currentDrag = drag.current;
                if (tool !== "move" && currentDrag.before) restore(currentDrag.before);
                if (tool === "mark" && markShape === "curve" && currentDrag.curvePhase === "bend" && curveDraft.current) {
                  const draft = curveDraft.current;
                  drawCurve(canvasRef.current!.getContext("2d")!, draft.start, draft.end, undefined, draft.color, draft.width);
                }
                drag.current = null;
              }
            }}
        />
        </div>
      </div>
    </div>
  </div>;
}
