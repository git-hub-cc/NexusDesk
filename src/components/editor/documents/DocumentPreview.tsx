import { observeElementSize } from "@/utils/elementSize";
import { storedNumber, useProjectUIState } from "@/hooks/usePersistentState";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { pathKey } from "@/utils/paths";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";
import { ChevronLeft, ChevronRight, ExternalLink, RotateCw, ZoomIn, ZoomOut } from "lucide-react";
import type { WorkBook } from "@e965/xlsx";
import { fsApi } from "@/utils/api";
import { isRemotePath } from "@/features/workspace/utils/remote";
import { pdfPageAtScrollOffset, pdfPreviewPageSize, renderPdfPreviewPage, type PdfPreviewResource } from "@/features/documents/utils/pdfPreview";
import { filterSpreadsheetRows, prepareSpreadsheetPreview } from "@/features/documents/utils/spreadsheetPreview";

function PdfPage({ resource, page, width, renderWidth, zoom, visible }: {
  resource: PdfPreviewResource; page: number; width: number; renderWidth: number; zoom: number; visible: boolean;
}) {
  const canvasHost = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 595, height: 842 });
  const [error, setError] = useState("");
  const [rendering, setRendering] = useState(true);
  const [hasFrame, setHasFrame] = useState(false);
  useEffect(() => {
    const element = canvasHost.current;
    if (!visible || !element) {
      setHasFrame(false);
      setRendering(true);
      setError("");
      return;
    }
    const controller = new AbortController();
    setError("");
    setRendering(true);
    // 在独立画布上渲染，完成后一次替换，避免清空已经显示的画面。
    const canvas = element.ownerDocument.createElement("canvas");
    void renderPdfPreviewPage(resource, canvas, page, renderWidth, zoom, controller.signal)
      .then(pageSize => {
        if (!pageSize || controller.signal.aborted || resource.signal.aborted) return;
        canvas.style.width = canvas.style.height = "100%";
        canvas.className = "block";
        element.replaceChildren(canvas);
        setSize(pageSize);
        setHasFrame(true);
      })
      .catch(reason => {
        if (!controller.signal.aborted && !resource.signal.aborted) setError(`PDF 页面加载失败：${String(reason)}`);
      }).finally(() => {
        if (!controller.signal.aborted && !resource.signal.aborted) setRendering(false);
      });
    return () => controller.abort();
  }, [resource, page, zoom, renderWidth, visible]);
  const display = pdfPreviewPageSize(size, width, zoom);
  return <div className="relative mx-auto bg-ide-preview-paper shadow-popover" style={{ width: display.width, height: display.height }} aria-label={`第 ${page} 页`}>
    {visible && <>
      {error && <p role="alert" className="absolute inset-x-4 top-4 text-ide-status-red text-ui-title">{error}</p>}
      {rendering && !hasFrame && <p role="status" className="absolute inset-x-4 top-4 text-ide-text-muted text-ui-title">正在渲染第 {page} 页…</p>}
      <div ref={canvasHost} className="h-full w-full" />
    </>}
  </div>;
}

function PdfPreview({ resource, active, root, path }: { resource: PdfPreviewResource; active: boolean; root: string; path: string }) {
  const host = useRef<HTMLDivElement>(null);
  const pages = useRef<(HTMLDivElement | null)[]>([]);
  const scrollFrame = useRef<number | null>(null);
  const jumpScrollTop = useRef<number | null>(null);
  const totalPages = resource.document.numPages;
  const [page, setPage] = useProjectUIState(root, `pdf.page:${pathKey(path)}`, value => Math.round(storedNumber(value, 1, 1, totalPages)));
  const [pageInput, setPageInput] = useState<string | null>(null);
  const [zoom, setZoom] = useProjectUIState(root, `pdf.zoom:${pathKey(path)}`, value => storedNumber(value, 1, 0.25, 4));
  const [width, setWidth] = useState(800);
  const [renderWidth, setRenderWidth] = useState(width);
  const committedWidth = useRef(width);
  const resizeAnchor = useRef<{ index: number; fraction: number } | null>(null);
  const [visible, setVisible] = useState(() => new Set([page]));
  const currentPage = useRef(page);
  const restored = useRef(false);
  currentPage.current = page;
  useLayoutEffect(() => {
    if (!active || !host.current || restored.current) return;
    const element = pages.current[currentPage.current - 1];
    if (element) {
      host.current.scrollTo({ top: element.offsetTop - 24 });
      restored.current = true;
    }
  }, [active, width, zoom, resource]);
  useLayoutEffect(() => {
    committedWidth.current = width;
    const anchor = resizeAnchor.current;
    resizeAnchor.current = null;
    if (!active || !anchor || !host.current) return;
    const element = pages.current[anchor.index];
    if (!element) return;
    host.current.scrollTo({ top: element.offsetTop - 24 + anchor.fraction * element.offsetHeight });
    jumpScrollTop.current = host.current.scrollTop;
  }, [active, width]);
  useEffect(() => {
    if (!active) return;
    const element = host.current;
    if (!element) return;
    let panelDragging = !!element.closest("[data-panel-dragging]");
    const updateWidth = () => {
      const nextWidth = element.clientWidth;
      if (nextWidth <= 0) return;
      if (nextWidth === committedWidth.current) {
        resizeAnchor.current = null;
      } else if (!resizeAnchor.current) {
        // 以视口顶部所在页及其页内比例为锚点，避免缩放时跳到其他页。
        const offset = element.scrollTop + 24;
        const index = pdfPageAtScrollOffset(pages.current, offset) - 1;
        const item = pages.current[index];
        if (item?.offsetHeight) {
          resizeAnchor.current = { index, fraction: (offset - item.offsetTop) / item.offsetHeight };
        }
      }
      setWidth(nextWidth);
      if (!panelDragging) setRenderWidth(nextWidth);
    };
    const onPanelDrag = (event: Event) => {
      panelDragging = (event as CustomEvent<boolean>).detail;
      if (!panelDragging) updateWidth();
    };
    const resize = new ResizeObserver(updateWidth);
    resize.observe(element);
    window.addEventListener("terminal-panel-drag", onPanelDrag);
    const observer = new IntersectionObserver(entries => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const number = Number((entry.target as HTMLElement).dataset.pdfPage);
          if (entry.isIntersecting) next.add(number);
          else next.delete(number);
        }
        return next;
      });
    }, { root: element, rootMargin: "800px 0px" });
    for (const item of pages.current) if (item) observer.observe(item);
    return () => {
      resize.disconnect();
      observer.disconnect();
      window.removeEventListener("terminal-panel-drag", onPanelDrag);
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    };
  }, [resource, active]);
  const scrollToPage = (number: number) => {
    const element = pages.current[number - 1];
    if (!element || !host.current) return;
    host.current.scrollTo({ top: element.offsetTop - 24 });
    // 文档末尾可能无法滚到目标页顶部，保留明确选中的页码，直到滚动位置变化。
    jumpScrollTop.current = host.current.scrollTop;
    setPage(number);
  };
  const onScroll = () => {
    if (!active) return;
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const scrollTop = host.current?.scrollTop;
      if (scrollTop === undefined || scrollTop === jumpScrollTop.current) return;
      jumpScrollTop.current = null;
      setPage(pdfPageAtScrollOffset(pages.current, scrollTop + 24));
    });
  };
  return <div className="flex flex-col h-full min-h-0">
    <div className="workspace-toolbar flex gap-3 px-3 py-2 border-b border-ide-panel-border text-ui-sm/4">
      <button title="上一页" disabled={page === 1} onClick={() => scrollToPage(page - 1)}><ChevronLeft size={14} /></button>
      <form className="flex shrink-0 items-center gap-1 tabular-nums" onSubmit={event => {
        event.preventDefault();
        const input = pageInput?.trim() ?? "";
        const target = Number(input);
        if (/^\d+$/.test(input) && target >= 1 && target <= totalPages) scrollToPage(target);
        setPageInput(null);
      }}>
        <span>第</span>
        <input data-allow-native-focus aria-label="跳转页码" title="输入页码后按回车跳转" inputMode="numeric"
          className="ide-control w-12 rounded-sm px-1 py-0.5 text-center" value={pageInput ?? page}
          onFocus={event => event.currentTarget.select()} onChange={event => setPageInput(event.target.value)}
          onBlur={() => setPageInput(null)} />
        <span>/ {totalPages} 页</span>
      </form>
      <button title="下一页" disabled={page === totalPages} onClick={() => scrollToPage(page + 1)}><ChevronRight size={14} /></button>
      <button title="缩小" onClick={() => setZoom(value => Math.max(0.25, value / 1.2))}><ZoomOut size={14} /></button>
      <button title="适合宽度" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
      <button title="放大" onClick={() => setZoom(value => Math.min(4, value * 1.2))}><ZoomIn size={14} /></button>
    </div>
    <div ref={host} onScroll={onScroll} className="relative flex-1 min-h-0 overflow-auto p-6">
      {Array.from({ length: totalPages }, (_, index) => <div key={index + 1} ref={element => { pages.current[index] = element; }} data-pdf-page={index + 1} className="mb-6 last:mb-0 min-w-fit">
        <PdfPage resource={resource} page={index + 1} width={width} renderWidth={renderWidth} zoom={zoom} visible={active && visible.has(index + 1)} />
      </div>)}
    </div>
  </div>;
}

const spreadsheetRowHeight = 28;
const spreadsheetRowStyle = { height: spreadsheetRowHeight };

function SpreadsheetPreview({ workbook, root, path }: { workbook: WorkBook; root: string; path: string }) {
  const [sheet, setSheet] = useProjectUIState(root, `spreadsheet.sheet:${pathKey(path)}`, value => typeof value === "string" && workbook.SheetNames.includes(value) ? value : workbook.SheetNames[0] ?? "");
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const container = useRef<HTMLDivElement>(null);
  const [utils, setUtils] = useState<typeof import("@e965/xlsx")["utils"]>();
  useEffect(() => { void import("@e965/xlsx").then(module => setUtils(module.utils)); }, []);
  useEffect(() => {
    if (!container.current) return;
    return observeElementSize(container.current, size => {
      if (size.height > 0) setHeight(size.height);
    });
  }, []);
  const data = useMemo(() => {
    return utils ? prepareSpreadsheetPreview(workbook.Sheets[sheet], utils) : { rows: [], columns: 0, truncated: false };
  }, [workbook, sheet, utils]);
  const rows = useMemo(() => filterSpreadsheetRows(data.rows, query), [data.rows, query]);
  const start = Math.max(0, Math.floor(scrollTop / spreadsheetRowHeight) - 5);
  const end = Math.min(rows.length, start + Math.ceil(height / spreadsheetRowHeight) + 12);
  const resetScroll = () => { setScrollTop(0); if (container.current) container.current.scrollTop = 0; };
  return <div className="h-full flex flex-col min-h-0 text-ui-sm/4">
    <div className="workspace-toolbar flex gap-3 px-3 py-2 border-b border-ide-panel-border">
      <select aria-label="工作表" className="ide-control rounded-sm px-2 py-1" value={sheet} onChange={event => { setSheet(event.target.value); resetScroll(); }}>
        {workbook.SheetNames.map(name => <option key={name}>{name}</option>)}
      </select>
      <input aria-label="搜索表格" placeholder="搜索当前工作表" className="ide-control min-w-0 rounded-sm px-2 py-1" value={query} onChange={event => { setQuery(event.target.value); resetScroll(); }} />
      <span className="shrink-0">{rows.length} 行</span>
    </div>
    {data.truncated && <p className="px-3 py-2 text-ide-status-yellow">仅预览前 100,000 行、256 列，完整内容请使用本地应用打开。</p>}
    <div ref={container} className="flex-1 min-h-0 overflow-auto select-text" onScroll={event => setScrollTop(event.currentTarget.scrollTop)}>
      <table className="spreadsheet-preview-table border-collapse table-fixed" style={{ "--spreadsheet-columns": data.columns } as CSSProperties}>
        <thead className="sticky top-0 bg-ide-bg z-10"><tr style={spreadsheetRowStyle}><th className="border border-ide-panel-border">行号</th>{Array.from({ length: data.columns }, (_, column) => <th key={column} className="border border-ide-panel-border">{utils?.encode_col(column)}</th>)}</tr></thead>
        <tbody>
          {start > 0 && <tr style={{ height: start * spreadsheetRowHeight }} aria-hidden="true"><td colSpan={data.columns + 1} /></tr>}
          {rows.slice(start, end).map(row => <tr key={row.index} className="hover:bg-ide-hover" style={spreadsheetRowStyle}>
            <td className="border border-ide-panel-border text-center text-ide-text-muted">{row.index + 1}</td>
            {Array.from({ length: data.columns }, (_, column) => <td key={column} className="border border-ide-panel-border px-2"><div className="truncate" title={String(row.cells[column] ?? "")}>{row.cells[column] ?? ""}</div></td>)}
          </tr>)}
          {end < rows.length && <tr style={{ height: (rows.length - end) * spreadsheetRowHeight }} aria-hidden="true"><td colSpan={data.columns + 1} /></tr>}
        </tbody>
      </table>
      {!rows.length && <p className="p-4 text-ide-text-muted">{query ? "没有匹配的内容" : "工作表为空"}</p>}
    </div>
  </div>;
}

export function DocumentPreview({ path, active }: { path: string; active: boolean }) {
  const root = useWorkspaceStore(state => state.rootPath) ?? path;
  const local = !path.startsWith("android://") && !isRemotePath(path);
  const [attempt, setAttempt] = useState(0);
  const [pdf, setPdf] = useState<PdfPreviewResource>();
  const [workbook, setWorkbook] = useState<WorkBook>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const lifetime = new AbortController();
    let task: ReturnType<typeof import("pdfjs-dist")["getDocument"]> | undefined;
    const requestId = crypto.randomUUID();
    const extension = path.split(".").pop()?.toLowerCase();
    setPdf(undefined);
    setWorkbook(undefined);
    setError("");
    setStatus(["doc", "ppt", "xls"].includes(extension ?? "") ? "正在将旧版 Office 转为新版格式并准备预览…" : ["docx", "pptx"].includes(extension ?? "") ? "正在转换为 PDF…" : "正在加载预览…");
    void (async () => {
      const convert = extension !== "pdf" && extension !== "xlsx";
      if (!local) throw new Error("请先将文档保存到本地，再进行预览。");
      const bytes = new Uint8Array(convert
        ? await invoke<number[]>("prepare_document_preview", { path, requestId })
        : await fsApi.readBinaryFile(path));
      if (cancelled) return;
      setStatus("正在加载预览…");
      if (extension === "xls" || extension === "xlsx") {
        const { read } = await import("@e965/xlsx");
        if (!cancelled) setWorkbook(read(bytes, { type: "array", cellHTML: false, cellFormula: false }));
      } else {
        const [pdfjs, { default: workerSrc }] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
        task = pdfjs.getDocument({ data: bytes });
        const document = await task.promise;
        if (!cancelled) setPdf({ document, signal: lifetime.signal });
      }
      if (!cancelled) setStatus("");
    })().catch(reason => {
      if (!cancelled) {
        setStatus("");
        setError(reason?.name === "PasswordException" ? "此 PDF 受密码保护，请先在本地应用中解除密码保护后重试。" : String(reason));
      }
    });
    return () => {
      cancelled = true;
      lifetime.abort();
      void task?.destroy().catch(() => {});
      void invoke("cancel_document_preview", { requestId }).catch(console.error);
    };
  }, [path, attempt, local]);
  return <div className="h-full flex flex-col bg-ide-bg text-ide-fg">
    <div className="workspace-toolbar flex gap-3 px-3 py-2 border-b border-ide-panel-border text-ui-sm/4">
      <span className="flex-1">文档预览 · 只读</span>
      <button className="flex items-center gap-1 hover:text-ide-text-on-accent" onClick={() => setAttempt(value => value + 1)}><RotateCw size={14} />重新加载</button>
      <button className="flex items-center gap-1 enabled:hover:text-ide-text-on-accent" disabled={!local} onClick={() => { void openPath(path).catch(reason => setError(String(reason))); }}><ExternalLink size={14} />本地打开</button>
    </div>
    {error ? <div role="alert" className="p-6 text-ui-title"><p className="text-ide-status-red whitespace-pre-wrap">{error}</p><button type="button" className="ide-button ide-button-secondary mt-4 rounded-sm px-3 py-1" onClick={() => setAttempt(value => value + 1)}>重试</button></div>
      : status ? <div role="status" className="p-6 text-ui-title text-ide-text-secondary">{status}</div>
        : <div className="flex-1 min-h-0">{pdf && !pdf.signal.aborted ? <PdfPreview key={`${path}:${attempt}`} resource={pdf} active={active} root={root} path={path} /> : workbook ? <SpreadsheetPreview key={`${path}:${attempt}`} workbook={workbook} root={root} path={path} /> : null}</div>}
  </div>;
}
