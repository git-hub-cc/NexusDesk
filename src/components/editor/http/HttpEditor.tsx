import { isRecord } from "@/utils/jsonTypes";
import { useEditorSplit } from "../shared/useEditorSplit";
import { useTransientFeedback } from "@/hooks/useTransientFeedback";
import { EditorModeButtons } from "../shared/EditorModeButtons";
import { settingsStorage } from "@/utils/globalSettings";
import { showError } from "@/utils/dialogs";
import { memo, useEffect, useRef, useState, useMemo, type MouseEvent } from "react";
import { Play, Square, Clock, HardDrive, Globe, AlertTriangle, LoaderCircle, Check, Download } from "lucide-react";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { CodeMirrorEditor } from "../code/CodeMirrorEditor";
import { extractStreamContent, extractResponseUrls } from "@/features/http/utils/httpStreamExtraction";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { compactResponseBase64 } from "@/features/http/utils/httpResponsePreview";
import { extractResponseBase64 } from "@/features/http/utils/httpBase64Extraction";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { codeFolding, foldGutter, foldKeymap } from "@codemirror/language";
import { editorHighlighting, languageForPath } from "../code/syntaxHighlight";

function createJsonFoldMarker(open: boolean) {
  const marker = document.createElement("span");
  marker.title = open ? "折叠此行" : "展开此行";

  const svgNamespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(svgNamespace, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const chevron = document.createElementNS(svgNamespace, "polyline");
  chevron.setAttribute("points", "9,6 15,12 9,18");
  chevron.setAttribute("fill", "none");
  chevron.setAttribute("stroke", "currentColor");
  chevron.setAttribute("stroke-width", "2");
  chevron.setAttribute("stroke-linecap", "round");
  chevron.setAttribute("stroke-linejoin", "round");
  if (open) chevron.setAttribute("transform", "rotate(90 12 12)");
  icon.append(chevron);
  marker.append(icon);
  return marker;
}

const JsonResponse = memo(({ content, isBinary }: { content: string; isBinary: boolean }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState("正在格式化 JSON…");

  useEffect(() => {
    let cancelled = false;
    let view: EditorView | undefined;
    setMessage("正在格式化 JSON…");
    const showJson = async () => {
      if (isBinary) {
        setMessage("二进制响应无法显示为 JSON 报文。");
        return;
      }
      try {
        JSON.parse(content);
      } catch {
        setMessage("响应内容不是有效的 JSON，可能为空或已被截断。");
        return;
      }
      try {
        const [prettier, babel, estree, language] = await Promise.all([
          import("prettier/standalone"), import("prettier/plugins/babel"),
          import("prettier/plugins/estree"), languageForPath("response.json"),
        ]);
        const formatted = await prettier.format(content, {
          parser: "json-stringify", plugins: [babel.default, estree.default], tabWidth: 2,
        });
        if (cancelled || !containerRef.current) return;
        view = new EditorView({
          parent: containerRef.current,
          state: EditorState.create({
            doc: formatted,
            extensions: [
              EditorState.readOnly.of(true), EditorView.editable.of(false),
              EditorView.contentAttributes.of({ tabindex: "0", "aria-label": "JSON 报文" }),
              lineNumbers(), language, editorHighlighting, codeFolding(),
              foldGutter({ markerDOM: createJsonFoldMarker }),
              keymap.of(foldKeymap),
              EditorView.theme({
                "&": { color: "var(--ide-text-primary)", backgroundColor: "var(--ide-surface-active)" },
                ".cm-scroller": { fontFamily: "var(--ide-font-mono)", overflow: "auto" },
                ".cm-gutters": { backgroundColor: "var(--ide-panel-bg)", color: "var(--ide-text-secondary)", borderColor: "var(--ide-panel-border)" },
                ".cm-foldGutter .cm-gutterElement": { display: "flex", alignItems: "center", justifyContent: "center" },
                ".cm-foldGutter svg": { display: "block", width: "1em", height: "1em" },
                ".cm-foldPlaceholder": { backgroundColor: "var(--ide-panel-bg)", color: "var(--ide-text-secondary)", borderColor: "var(--ide-panel-border)" },
              }),
            ],
          }),
        });
        setMessage("");
      } catch {
        if (!cancelled) setMessage("JSON 报文格式化失败，请重新打开此标签重试。");
      }
    };
    void showJson();
    return () => { cancelled = true; view?.destroy(); };
  }, [content, isBinary]);

  return <div className="text-ui-sm/4">
    {message && <p role="status" className="text-ide-text-secondary">{message}</p>}
    <div ref={containerRef} />
  </div>;
});

const ResponseText = memo(({ content, className }: { content: string; className: string }) => {
  const preview = useMemo(() => compactResponseBase64(content), [content]);
  return <pre className={className} onCopy={event => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!event.currentTarget.contains(range.startContainer) || !event.currentTarget.contains(range.endContainer)) return;
    const prefix = range.cloneRange();
    prefix.selectNodeContents(event.currentTarget);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    event.clipboardData.setData("text/plain", preview.copySelection(start, start + range.toString().length));
    event.preventDefault();
  }}>{preview.text}</pre>;
});

interface HttpRequest {
  id: string;
  name: string;
  method: string;
  url: string;
  headers: [string, string][];
  body: string;
  lineStart: number;
}

interface HttpResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  timeMs: number;
  sizeBytes: number;
  isBinary: boolean;
  truncated: boolean;
}

function Base64DownloadLink({ url, mimeType, index }: { url: string; mimeType: string; index: number }) {
  const [started, setStarted] = useState(false);

  useEffect(() => {
    if (!started) return;
    const timer = window.setTimeout(() => setStarted(false), 2000);
    return () => window.clearTimeout(timer);
  }, [started]);

  const Icon = started ? Check : Download;
  return (
    <a
      href={url}
      download={`response-${index + 1}`}
      aria-disabled={started}
      onClick={event => {
        if (started) event.preventDefault();
        else setStarted(true);
      }}
      className={started ? "cursor-default text-ide-status-green" : "cursor-pointer hover:text-ide-link hover:underline active:brightness-75"}
    >
      {mimeType} · <Icon size={14} className="inline-block" aria-hidden="true" />{" "}
      <span aria-live="polite">{started ? "已发起下载" : "下载内容"}</span>
    </a>
  );
}

function parseHttpFile(content: string): HttpRequest[] {
  const requests: HttpRequest[] = [];
  const lines = content.split(/\r?\n/);
  let current: Partial<HttpRequest> & { headerPhase: boolean } = { headerPhase: true, headers: [], body: "", lineStart: 0 };

  const commitCurrent = () => {
    if (current.method && current.url) {
      requests.push({
        id: JSON.stringify([current.method, current.url, current.name || "", requests.filter(r => r.method === current.method && r.url === current.url && r.name === (current.name || `${current.method} ${current.url}`)).length]),
        name: current.name || `${current.method} ${current.url}`,
        method: current.method,
        url: current.url,
        headers: current.headers || [],
        body: (current.body || "").trim(),
        lineStart: current.lineStart || 0,
      });
    }
    current = { headerPhase: true, headers: [], body: "", lineStart: 0 };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("###")) {
      commitCurrent();
      const name = line.replace(/^###\s*/, "").trim();
      if (name) current.name = name;
      current.lineStart = i + 1;
      continue;
    }
    if (line.trim().startsWith("#") || line.trim().startsWith("//")) {
      if (!current.name && current.headerPhase && !current.method) {
        current.name = line.replace(/^[#/]+\s*/, "").trim();
      }
      continue;
    }
    if (current.headerPhase) {
      if (line.trim() === "") {
        if (current.method) current.headerPhase = false;
        continue;
      }
      if (!current.method) {
        const match = line.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|TRACE)\s+(.+)$/i);
        if (match) {
          current.method = match[1].toUpperCase();
          current.url = match[2].trim();
          if (!current.lineStart) current.lineStart = i + 1;
        } else if (line.trim().startsWith("http")) {
          current.method = "GET";
          current.url = line.trim();
          if (!current.lineStart) current.lineStart = i + 1;
        }
      } else {
        const colonIdx = line.indexOf(":");
        if (colonIdx > 0) {
          current.headers!.push([line.slice(0, colonIdx).trim(), line.slice(colonIdx + 1).trim()]);
        }
      }
    } else {
      current.body += line + "\n";
    }
  }
  commitCurrent();
  return requests;
}

const HttpRequestProgress = ({ startedAt }: { startedAt: number }) => {
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    setNow(performance.now());
    const timer = window.setInterval(() => setNow(performance.now()), 100);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div role="status" className="flex items-center gap-2 rounded-sm border border-ide-panel-border bg-ide-panel-bg p-3 text-ui-sm/4 text-ide-text-secondary">
      <LoaderCircle size={14} className="animate-spin text-ide-accent" aria-hidden="true" />
      <span>请求中</span>
      <span aria-hidden="true">·</span>
      <span role="timer" aria-live="off" className="tabular-nums">已等待 {Math.max(0, (now - startedAt) / 1000).toFixed(1)} 秒</span>
    </div>
  );
};

const HttpDebugger = memo(({ content, filePath, pane }: { content: string; filePath: string; pane: "left" | "right" }) => {
  const requests = useMemo(() => parseHttpFile(content), [content]);
  const openResponseUrl = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
    event.preventDefault();
    try {
      const url = new URL(event.currentTarget.href);
      const state = useWorkspaceStore.getState();
      const id = `browser:${crypto.randomUUID()}`;
      state.openTab({ id, path: id, title: url.hostname, browser: { root: state.rootPath ?? "", url: url.href } }, { pane });
    } catch (error) {
      void showError(`打开链接失败：${String(error)}`);
    }
  };

  const readLimit = (name: string, fallback: number) => {
    const value = Number(settingsStorage.getItem(`nexusdesk.http.limits.${name}`));
    return Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1024 * 1024) ? value : fallback;
  };
  const [timeoutSeconds, setTimeoutSeconds] = useState(() => readLimit("timeoutSeconds", 300));
  const [maxSizeMb, setMaxSizeMb] = useState(() => readLimit("maxSizeMb", 20));
  const [maxImageSizeMb, setMaxImageSizeMb] = useState(() => readLimit("maxImageSizeMb", 20));
  const [maxImageCount, setMaxImageCount] = useState(() => readLimit("maxImageCount", 10));
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [responseTab, setResponseTab] = useState<"body" | "json" | "extract" | "urls" | "base64">("body");
  const [templates, setTemplates] = useState<Record<string, string>>(() => {
    try { return readExtractionTemplates(); } catch { return {}; }
  });
  const [storageError, setStorageError] = useState("");
  const templateInputRef = useRef<HTMLTextAreaElement>(null);
  const [activeReqId, setActiveReqId] = useState<string | null>(null);
  const [responses, setResponses] = useState<Record<string, HttpResponse>>({});
  const [loading, setLoading] = useState<Record<string, { startedAt: number } | undefined>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (requests.length > 0 && !activeReqId) {
      setActiveReqId(requests[0].id);
    } else if (requests.length > 0 && activeReqId && !requests.find(r => r.id === activeReqId)) {
      setActiveReqId(requests[0].id);
    }
  }, [requests, activeReqId]);

  const activeReq = requests.find(r => r.id === activeReqId);

  const templateKey = JSON.stringify([filePath.replace(/\\/g, "/"), activeReq?.id]);
  const extractedUrls = useMemo(() => extractResponseUrls(activeReq ? responses[activeReq.id]?.body || "" : ""), [activeReq, responses]);
  const extractedBase64 = useMemo(() => responseTab === "base64" ? extractResponseBase64(activeReq ? responses[activeReq.id]?.body || "" : "") : [], [activeReq, responses, responseTab]);
  const template = typeof templates[templateKey] === "string" ? templates[templateKey] : "";
  const extraction = useMemo(() => {
    try { return { ...extractStreamContent(activeReq ? responses[activeReq.id]?.body || "" : "", template), error: "" }; }
    catch (error) { return { content: "", matches: 0, error: error instanceof SyntaxError ? "模板不是有效的 JSON，请填写包含 {{content}} 的 JSON 节点。" : String(error) }; }
  }, [activeReq, responses, template]);
  const saveTemplate = (value: string, key = templateKey) => {
    const next = { ...templates, [key]: value };
    setTemplates(next);
    try {
      const saved = readExtractionTemplates();
      settingsStorage.setItem("nexusdesk.http.extraction.v1", JSON.stringify({ ...saved, [key]: value }));
      setStorageError("");
    } catch { setStorageError("本地缓存不可用，模板仅在当前页面保留。"); }
  };

  const sendRequest = async (req: HttpRequest) => {
    const startedAt = performance.now();
    setLoading(prev => ({ ...prev, [req.id]: { startedAt } }));
    setErrors(prev => ({ ...prev, [req.id]: "" }));
    try {
      const res = await invoke<HttpResponse>("send_http_request", {
        requestId: req.id,
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
        sourcePath: filePath,
        maxImageCount,
        maxImageSizeBytes: Math.floor(maxImageSizeMb * 1024 * 1024),
        timeout: timeoutSeconds,
        maxSizeBytes: Math.floor(maxSizeMb * 1024 * 1024),
      });
      setResponses(prev => ({ ...prev, [req.id]: res }));
    } catch (err) {
      setErrors(prev => ({ ...prev, [req.id]: String(err) }));
    } finally {
      setLoading(prev => ({ ...prev, [req.id]: undefined }));
    }
  };

  const cancelRequest = async (reqId: string) => {
    try {
      await invoke("cancel_http_request", { requestId: reqId });
    } catch (e) {
      console.error("Failed to cancel request", e);
    }
  };

  const activeResponse = activeReq ? responses[activeReq.id] : undefined;
  const imageSaved = useTransientFeedback(activeResponse);
  const imageType = activeResponse?.headers.find(([key]) => key.toLowerCase() === "content-type")?.[1].split(";")[0].trim().toLowerCase() || "";
  const isImage = imageType.startsWith("image/");
  const saveImage = async () => {
    if (!activeResponse || activeResponse.truncated || !isImage) return;
    setSaving(true);
    imageSaved.clear();
    setSaveError("");
    try {
      const extension = ({ "image/jpeg": "jpg", "image/svg+xml": "svg", "image/x-icon": "ico" } as Record<string, string>)[imageType] || imageType.slice(6).replace(/[^a-z0-9]/g, "") || "png";
      const path = await save({ defaultPath: `response.${extension}`, filters: [{ name: "图片", extensions: [extension] }] });
      if (path) {
        const bytes = Uint8Array.from(atob(activeResponse.body), char => char.charCodeAt(0));
        await invoke("write_binary_file", { path, bytes: Array.from(bytes) });
        imageSaved.show();
      }
    } catch (error) { setSaveError(String(error)); }
    finally { setSaving(false); }
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const getStatusColor = (status: number) => {
    if (status >= 200 && status < 300) return "text-ide-status-green";
    if (status >= 300 && status < 400) return "text-ide-link";
    if (status >= 400 && status < 500) return "text-ide-status-yellow";
    return "text-ide-status-red";
  };

  return (
    <div className="flex flex-col h-full bg-ide-bg text-ui-title">
      <div className="flex flex-wrap items-center gap-3 px-3 py-2 border-b border-ide-panel-border text-ui-sm/4">
        <label className="flex items-center gap-1">超时（秒）<input aria-label="请求超时（秒）" type="number" min={1} step={1} value={timeoutSeconds} onChange={event => { const value = Number(event.target.value); if (Number.isSafeInteger(value) && value > 0) { setTimeoutSeconds(value); settingsStorage.setItem("nexusdesk.http.limits.timeoutSeconds", String(value)); } }} className="w-20 rounded-sm ide-control px-2 py-1" /></label>
        <label className="flex items-center gap-1">截断大小（MB）<input aria-label="响应截断大小（MB）" type="number" min={1} step={1} value={maxSizeMb} onChange={event => { const value = Number(event.target.value); if (Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1024 * 1024)) { setMaxSizeMb(value); settingsStorage.setItem("nexusdesk.http.limits.maxSizeMb", String(value)); } }} className="w-20 rounded-sm ide-control px-2 py-1" /></label>
        <label className="flex items-center gap-1">单张图片（MB）<input aria-label="单张图片大小上限（MB）" type="number" min={1} step={1} value={maxImageSizeMb} onChange={event => { const value = Number(event.target.value); if (Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1024 * 1024)) { setMaxImageSizeMb(value); settingsStorage.setItem("nexusdesk.http.limits.maxImageSizeMb", String(value)); } }} className="w-20 rounded-sm ide-control px-2 py-1" /></label>
        <label className="flex items-center gap-1">图片数量<input aria-label="图片数量上限" type="number" min={1} step={1} value={maxImageCount} onChange={event => { const value = Number(event.target.value); if (Number.isSafeInteger(value) && value > 0) { setMaxImageCount(value); settingsStorage.setItem("nexusdesk.http.limits.maxImageCount", String(value)); } }} className="w-20 rounded-sm ide-control px-2 py-1" /></label>
      </div>
      <div className="flex-1 flex min-h-0">
        <div className="w-1/3 border-r border-ide-panel-border flex flex-col min-w-[200px]">
          <div className="px-3 py-2 border-b border-ide-panel-border font-semibold text-ui-sm/4 text-ide-text-secondary">请求列表 ({requests.length})</div>
          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {requests.map(req => (
              <div
                key={req.id}
                onClick={() => setActiveReqId(req.id)}
                className={`flex items-center gap-2 p-2 rounded-sm cursor-default border ${activeReqId === req.id ? "bg-ide-selection border-ide-accent text-ide-text-on-accent" : "border-transparent hover:bg-ide-tree-hover text-ide-text-primary"}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className={`text-ui-sm/4 font-bold ${activeReqId === req.id ? "text-ide-text-on-accent" : "text-ide-accent"}`}>{req.method}</div>
                  <div className="truncate text-ui-sm/4" title={req.url}>{req.name}</div>
                </div>
                <button
                  type="button"
                  title={loading[req.id] ? "取消请求" : "发送请求"}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (loading[req.id]) {
                      void cancelRequest(req.id);
                      return;
                    }
                    setActiveReqId(req.id);
                    void sendRequest(req);
                  }}
                  className={`grid size-8 shrink-0 place-items-center rounded-sm cursor-pointer hover:bg-ide-tree-hover ${loading[req.id] ? "text-ide-status-red" : "text-ide-status-green"}`}
                >
                  {loading[req.id] ? <Square size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
                </button>
              </div>
            ))}
            {requests.length === 0 && <div className="text-ide-text-muted text-ui-sm/4 text-center mt-4">未解析到有效请求</div>}
          </div>
        </div>
        <div className="flex-1 flex flex-col min-w-0">
          {activeReq ? (
            <>
              <div className="p-3 border-b border-ide-panel-border bg-ide-panel-bg flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-bold text-ide-accent shrink-0">{activeReq.method}</span>
                  <span className="truncate text-ide-text-primary select-text" title={activeReq.url}>{activeReq.url}</span>
                </div>
                <button
                  onClick={() => loading[activeReq.id] ? cancelRequest(activeReq.id) : sendRequest(activeReq)}
                  className="ml-2 shrink-0 flex items-center gap-1 ide-button ide-button-primary px-3 py-1.5 rounded-sm"
                >
                  {loading[activeReq.id] ? <Square size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
                  {loading[activeReq.id] ? "取消" : "发送"}
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-4">
                {loading[activeReq.id] && (
                  <HttpRequestProgress key={activeReq.id} startedAt={loading[activeReq.id]!.startedAt} />
                )}
                {errors[activeReq.id] && (
                  <div className="p-3 rounded-sm bg-ide-danger/10 border border-ide-danger/20 text-ide-status-red text-ui-sm/4 break-words">
                    <div className="flex items-center gap-1 mb-1 font-bold"><AlertTriangle size={14} /> 请求失败</div>
                    {errors[activeReq.id]}
                  </div>
                )}
                {responses[activeReq.id] && !loading[activeReq.id] && (
                  <div className="flex flex-col gap-3 h-full">
                    <div className="flex flex-wrap items-center gap-4 text-ui-sm/4 bg-ide-panel-bg p-2 rounded-sm border border-ide-panel-border shrink-0">
                      <div className={`font-bold flex items-center gap-1 ${getStatusColor(responses[activeReq.id].status)}`}>
                        <Globe size={14} /> {responses[activeReq.id].status} {responses[activeReq.id].statusText}
                      </div>
                      <div className="flex items-center gap-1 text-ide-text-secondary"><Clock size={14} /> {responses[activeReq.id].timeMs} ms</div>
                      <div className="flex items-center gap-1 text-ide-text-secondary"><HardDrive size={14} /> {formatSize(responses[activeReq.id].sizeBytes)}</div>
                    </div>
                    {responses[activeReq.id].truncated && (
                      <div className="text-ui-sm/4 text-ide-status-yellow flex items-center gap-1 shrink-0">
                        <AlertTriangle size={14} /> 响应体积过大，已截断显示。
                      </div>
                    )}
                    <div className="flex-1 flex flex-col min-h-0 border border-ide-panel-border rounded-sm overflow-hidden">
                      <div className="bg-ide-panel-bg flex text-ui-sm/4 font-semibold text-ide-text-secondary border-b border-ide-panel-border shrink-0" role="tablist" aria-label="响应内容">
                        <button role="tab" aria-selected={responseTab === "body"} onClick={() => setResponseTab("body")} className="px-3 py-1.5 aria-selected:bg-ide-tab-active-bg aria-selected:text-ide-text-on-accent">报文</button>
                        <button role="tab" aria-selected={responseTab === "json"} onClick={() => setResponseTab("json")} className="px-3 py-1.5 aria-selected:bg-ide-tab-active-bg aria-selected:text-ide-text-on-accent">JSON 报文</button>
                        <button role="tab" aria-selected={responseTab === "extract"} onClick={() => setResponseTab("extract")} className="px-3 py-1.5 aria-selected:bg-ide-tab-active-bg aria-selected:text-ide-text-on-accent">流式提取</button>
                        <button role="tab" aria-selected={responseTab === "urls"} onClick={() => setResponseTab("urls")} className="px-3 py-1.5 aria-selected:bg-ide-tab-active-bg aria-selected:text-ide-text-on-accent">URL 提取</button>
                        <button role="tab" aria-selected={responseTab === "base64"} onClick={() => setResponseTab("base64")} className="px-3 py-1.5 aria-selected:bg-ide-tab-active-bg aria-selected:text-ide-text-on-accent">Base64 提取</button>
                      </div>
                      {responseTab === "extract" && <div className="p-3 flex flex-col gap-2 border-b border-ide-panel-border">
                        <div className="flex flex-wrap items-center gap-2">
                          <label htmlFor={`extract-${activeReq.id}`} className="text-ui-sm/4 text-ide-text-secondary">内容匹配模板（按请求自动保存）</label>
                          <button type="button" className="text-ui-sm/4 text-ide-accent" onMouseDown={event => event.preventDefault()} onClick={() => {
                            const input = templateInputRef.current;
                            if (!input) return;
                            const marker = "{{content}}";
                            const start = input.selectionStart;
                            const end = input.selectionEnd;
                            const scrollTop = input.scrollTop;
                            saveTemplate(template.slice(0, start) + marker + template.slice(end));
                            requestAnimationFrame(() => {
                              if (templateInputRef.current !== input) return;
                              input.focus({ preventScroll: true });
                              input.setSelectionRange(start + marker.length, start + marker.length);
                              input.scrollTop = scrollTop;
                            });
                          }}>插入 {"{{content}}"}</button>
                        </div>
                        <textarea ref={templateInputRef} id={`extract-${activeReq.id}`} aria-label="流式提取模板" value={template} onChange={event => saveTemplate(event.target.value)} spellCheck={false} rows={5} placeholder={'data: {"choices":[{"delta":{"content":"{{content}}"}}]}'} className="w-full resize-y ide-control rounded-sm p-2 font-mono text-ui-sm/4" />
                        <p className="text-ui-sm/4 text-ide-text-secondary">填写部分 JSON 节点，用 {"{{content}}"} 标记文本位置。响应完成后按顺序拼接 SSE / JSONL 中的内容。</p>
                        {(storageError || extraction.error) && <p role="alert" className="text-ui-sm/4 text-ide-status-yellow">{storageError || extraction.error}</p>}
                      </div>}
                      {isImage && <div className="px-3 py-2 text-ui-sm/4 border-b border-ide-panel-border">
                        <button disabled={saving || activeResponse?.truncated} onClick={saveImage} aria-live="polite"
                          className={imageSaved.visible ? "text-ide-status-green" : "text-ide-accent disabled:opacity-50"}>
                          {saving ? "保存中…" : imageSaved.visible ? <><Check size={14} className="inline-block" aria-hidden="true" /> 已保存</> : "保存图片"}
                        </button>
                        {activeResponse?.truncated && <span className="ml-2 text-ide-status-yellow">图片已截断，请调大截断大小后重新请求以预览和保存完整图片。</span>}
                        {saveError && <p role="alert" className="text-ide-status-red">{saveError}</p>}
                      </div>}
                      <div tabIndex={-1} data-allow-text-selection aria-label={responseTab === "json" ? "JSON 报文" : "报文"} className="ide-content-surface flex-1 overflow-auto p-3 bg-ide-surface-active select-text">
                        {responseTab === "json" ? (
                          <JsonResponse key={activeReq.id} content={responses[activeReq.id].body} isBinary={responses[activeReq.id].isBinary} />
                        ) : responseTab === "base64" ? (
                          <div className="flex flex-col gap-3">
                            {extractedBase64.map(({ url, mimeType, kind }, index) => <figure key={`${activeReq.id}-${index}`} className="min-w-0">
                              {kind === "image" && <img src={url} alt={`Base64 图片 ${index + 1}`} loading="lazy" className="max-w-full h-auto" />}
                              {kind === "video" && <video src={url} controls preload="none" className="max-w-full h-auto" />}
                              {kind === "audio" && <audio src={url} controls preload="none" className="max-w-full" />}
                              <figcaption className="mt-1 text-ui-sm/4 text-ide-accent break-all">
                                <Base64DownloadLink url={url} mimeType={mimeType} index={index} />
                              </figcaption>
                              <ResponseText content={url} className="mt-1 text-ui-sm/4 font-mono text-ide-text-secondary whitespace-pre-wrap break-all select-text" />
                            </figure>)}
                            {!extractedBase64.length && <p className="text-ui-sm/4 text-ide-text-secondary">未识别到带 data: 前缀的 Base64 内容。</p>}
                          </div>
                        ) : responseTab === "urls" ? (
                          <div className="flex flex-col gap-3">
                            {extractedUrls.map(({ url, kind }, index) => <figure key={url} className="min-w-0">
                              {kind === "image" && <img src={url} alt={`Image ${index + 1}`} referrerPolicy="no-referrer" className="max-w-full h-auto" />}
                              {kind === "video" && <video src={url} controls preload="metadata" className="max-w-full h-auto" />}
                              <figcaption className="mt-1 text-ui-sm/4 text-ide-accent break-all">
                                <a href={url} onClick={openResponseUrl} onAuxClick={openResponseUrl}>{url}</a>
                              </figcaption>
                            </figure>)}
                            {!extractedUrls.length && <p className="text-ui-sm/4 text-ide-text-secondary">未识别到 URL。</p>}

                          </div>
                        ) : responseTab === "extract" ? (
                          <pre className="text-ui-sm/4 font-mono text-ide-text-primary whitespace-pre-wrap break-words">{extraction.content || (!template.trim() ? "请填写提取模板。" : extraction.error ? "请修正提取模板。" : `未匹配到文本内容（${extraction.matches} 个节点）。`)}</pre>
                        ) : isImage && !responses[activeReq.id].truncated ? (
                          <img src={`data:${imageType};base64,${responses[activeReq.id].body}`} alt="HTTP 响应图片" className="max-w-full h-auto" />
                        ) : responses[activeReq.id].isBinary ? (
                          <div className="text-ide-text-muted italic text-ui-sm/4">二进制数据 ({formatSize(responses[activeReq.id].sizeBytes)})</div>
                        ) : (
                          <ResponseText className="text-ui-sm/4 font-mono text-ide-text-primary whitespace-pre-wrap break-all" content={responses[activeReq.id].body} />
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 max-h-48 flex flex-col border border-ide-panel-border rounded-sm overflow-hidden">
                      <div className="bg-ide-panel-bg px-3 py-1.5 text-ui-sm/4 font-semibold text-ide-text-secondary border-b border-ide-panel-border shrink-0">Response Headers</div>
                      <div tabIndex={-1} data-allow-text-selection aria-label="Response Headers" className="ide-content-surface overflow-auto p-2 bg-ide-surface-active select-text">
                        <table className="w-full text-ui-sm/4 text-left">
                          <tbody>
                            {responses[activeReq.id].headers.map(([k, v], i) => (
                              <tr key={i} className="border-b border-ide-border-subtle last:border-0">
                                <td className="py-1 pr-2 font-semibold text-ide-text-secondary w-1/3 align-top break-all">{k}</td>
                                <td className="py-1 text-ide-text-primary break-all">{v}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}
                {!responses[activeReq.id] && !errors[activeReq.id] && !loading[activeReq.id] && (
                  <div className="text-ide-text-muted text-ui-sm/4 text-center mt-10">点击发送按钮执行请求</div>
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-ide-text-muted text-ui-sm/4">请在左侧选择一个请求</div>
          )}
        </div>
      </div>
    </div>
  );
});

function readExtractionTemplates(): Record<string, string> {
  const saved: unknown = JSON.parse(settingsStorage.getItem("nexusdesk.http.extraction.v1") || "{}");
  if (!isRecord(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  ));
}

export function HttpEditor({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const setFocusedPane = useWorkspaceStore(state => state.setFocusedPane);
  const setMode = useWorkspaceStore(state => state.setMarkdownMode);
  const [sourceWidth, setSourceWidth] = useState(50);
  const { splitContainerRef, containerStyle, sourceStyle, splitHandle } = useEditorSplit({
    position: sourceWidth, onChange: setSourceWidth, label: "调整源码与调试器宽度",
  });

  const mode: NonNullable<Tab["markdownMode"]> = tab.markdownMode ?? "split";

  return (
    <div className="absolute inset-0 flex min-h-0 flex-col" onFocusCapture={() => setFocusedPane(pane)} onPointerDown={() => setFocusedPane(pane)}>
      <div className="workspace-toolbar workspace-toolbar-scroll markdown-toolbar" role="group" aria-label="HTTP 显示模式">
        <EditorModeButtons mode={mode} onChange={id => setMode(tab.id, pane, id)} />
      </div>
      <div ref={splitContainerRef} className="flex min-h-0 flex-1 overflow-hidden" style={containerStyle}>
        <div className={`relative min-w-0 ${mode === "preview" ? "hidden" : mode === "split" ? "shrink-0" : "w-full"}`}
             style={mode === "split" ? sourceStyle : undefined}>
          <CodeMirrorEditor pane={pane} tabId={tab.id} navigationEnabled={active && mode !== "preview"} />
        </div>
        {mode === "split" && splitHandle}
        {mode !== "source" && (
          <div className={`ide-content-surface min-w-0 overflow-hidden ${mode === "split" ? "flex-1" : "w-full"}`} tabIndex={0}>
            <HttpDebugger key={tab.path} filePath={tab.path} content={tab.content ?? ""} pane={pane} />
          </div>
        )}
      </div>
    </div>
  );
}
