import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Activity, ChevronDown, ChevronRight, Copy, FileDown, LoaderCircle, Trash2, X } from "lucide-react";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { type NetworkRequest } from "@/features/network/utils/networkMonitor";
import { NetworkInspector } from "./NetworkInspector";
import { asRecord, correlatePreparedCaptures, inspectMessage, prepareOperationCapture, responseItems, type CaptureState } from "@/features/network/utils/networkInspection";
import { OperationTime } from "./OperationTime";
import { readArchivedRequest, recordCodexDiagnostic, watchCodexProxy } from "@/features/codex/utils/codexProxy";
import { exportCodexMarkdown } from "@/features/codex/utils/codexExport";
import { flushConsoleLogs } from "@/utils/logging";
import { observeElementSize } from "@/utils/elementSize";

const size = (value: number) => value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;

const statusColor = (item: NetworkRequest) => {
  if (item.inFlight) return "text-ide-accent";
  if (item.status === null) return "text-ide-text-secondary";
  if (item.status >= 400) return "text-ide-status-red";
  return "text-ide-status-green";
};

const streamLabel = (item: NetworkRequest) => {
  if ((item.pingCount ?? 0) > 0) {
    return `${item.inFlight ? "Ping 中" : "Ping"} · ${item.pingCount} 次`;
  }
  const label = {
    receiving: "接收中", completed: "已完成", closed: "客户端关闭", error: "异常", unconfirmed: "完成未确认",
  }[item.streamState ?? (item.inFlight ? "receiving" : item.failed ? "error" : "completed")];
  return (item.attemptNumber ?? 0) > 1 ? `${label} ${item.attemptNumber}` : label;
};

const streamColor = (item: NetworkRequest) => item.streamState === "closed" || item.streamState === "unconfirmed"
  ? "text-ide-status-yellow" : item.failed ? "text-ide-status-red" : item.inFlight ? "text-ide-accent" : "text-ide-status-green";

export const NetworkMonitor: React.FC<{ open: boolean; onToggle: () => void }> = ({ open, onToggle }) => {
  const [{ items, operations }, setCapture] = useState<CaptureState>({ items: [], operations: {} });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ id: number; item?: NetworkRequest; error?: string } | null>(null);
  const selected = items.find(item => item.id === selectedId);
  const selectedDetail = detail?.id === selectedId ? detail : null;
  const clearedThrough = useRef(0);
  const [copyStatus, setCopyStatus] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState("");
  const [exportingLogs, setExportingLogs] = useState(false);
  const toolbarRef = useRef<HTMLElement>(null);
  const loggedOperations = useRef(new Map<number, string>());
  const preparedCaptures = useRef(new WeakMap<NetworkRequest, Promise<Awaited<ReturnType<typeof prepareOperationCapture>> | null>>());
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    return observeElementSize(toolbar, () => {
      toolbar.removeAttribute("data-compact");
      toolbar.toggleAttribute("data-compact", toolbar.scrollWidth > toolbar.clientWidth);
    }, { measureImmediately: true });
  }, [items.length, exporting, exportingLogs]);
  const exportLogs = async () => {
    setExportingLogs(true);
    setExportStatus("");
    try {
      const path = await save({
        title: "导出 Codex 诊断日志",
        defaultPath: `codex-logs-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
      if (!path) return;
      await flushConsoleLogs();
      const sessionIds = new Set<string>();
      const callIds = new Set<string>();
      for (const item of items) {
        if (item.archived) continue;
        const body = inspectMessage(item.requestMessage, false).json;
        const sessionId = asRecord(body.client_metadata).session_id;
        if (typeof sessionId === "string") sessionIds.add(sessionId);
        for (const value of [...(Array.isArray(body.input) ? body.input : []), ...responseItems(inspectMessage(item.responseMessage, false)).map(output => output.value)]) {
          const id = asRecord(value).call_id;
          if (typeof id === "string") callIds.add(id);
        }
      }
      const report = await exportCodexMarkdown(items, operations).catch(error => ({
        content: "# Codex 请求记录\n\n请求报告生成失败，请查看 manifest.json。\n",
        warnings: [`请求报告生成失败（请求 ID ${items.map(item => item.id).join(", ")}）：${String(error)}`],
      }));
      const result = await invoke<{ fileCount: number; sessionCount: number; warnings: string[] }>("codex_export_logs", {
        path,
        context: {
          startedAt: items.at(-1)?.startedAt ?? null,
          sessionIds: [...sessionIds], callIds: [...callIds],
          requestReport: report.content,
          requestReportWarnings: report.warnings,
          correlations: operationSummaries(items, operations),
        },
      });
      setExportStatus(`已导出 ${result.fileCount} 个日志文件，包含 ${result.sessionCount} 个 Codex 会话${result.warnings.length ? `；${result.warnings.length} 项缺失或异常详见压缩包 manifest.json` : ""}`);
    } catch (error) {
      setExportStatus(`日志导出失败：${String(error)}`);
    } finally { setExportingLogs(false); }
  };
  const exportRequests = async () => {
    setExporting(true);
    setExportStatus("");
    try {
      const filename = `codex-requests-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
      let warningCount: number;
      if (isTauri()) {
        const path = await save({ title: "导出 Codex 请求", defaultPath: filename, filters: [{ name: "Markdown", extensions: ["md"] }] });
        if (!path) return;
        const { content, warnings } = await exportCodexMarkdown(items, operations);
        await invoke("write_file", { path, content });
        warningCount = warnings.length;
      } else {
        const { content, warnings } = await exportCodexMarkdown(items, operations);
        const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        warningCount = warnings.length;
      }
      setExportStatus(`已导出 ${items.length} 条请求${warningCount ? `，其中 ${warningCount} 条正文不可用` : ""}`);
    } catch (error) {
      setExportStatus(`导出失败：${String(error)}`);
    } finally { setExporting(false); }
  };
  const copyMessage = async (label: string, message: string) => {
    try { await navigator.clipboard.writeText(message); setCopyStatus(`${label}已复制`); }
    catch { setCopyStatus("复制失败，请选中文本后按 Ctrl+C 手动复制"); }
  };
  useEffect(() => watchCodexProxy(undefined, batch => {
    const updates = batch.filter(item => item.id < clearedThrough.current);
    if (!updates.length) return;
    setCapture(current => {
      const rows = new Map(current.items.map(item => [item.id, item]));
      for (const item of updates) rows.set(item.id, item);
      const items = Array.from(rows.values()).sort((a, b) => b.startedAt - a.startedAt || a.id - b.id);
      return { ...current, items };
    });
  }), []);
  useEffect(() => {
    if (!selected?.archived) return;
    let cancelled = false;
    void readArchivedRequest(selected).then(item => {
      if (!cancelled) setDetail({ id: selected.id, item });
    }).catch(error => {
      if (!cancelled) setDetail({ id: selected.id, error: `读取请求详情失败：${String(error)}` });
    });
    return () => { cancelled = true; };
  }, [selected]);
  useEffect(() => {
    if (!items.length) return;
    let cancelled = false;
    void (async () => {
      const candidates: Parameters<typeof correlatePreparedCaptures>[0] = [];
      for (const item of [...items].reverse()) {
        if (cancelled) return;
        let prepared = preparedCaptures.current.get(item);
        if (prepared === undefined) {
          prepared = (async () => {
            if (item.archiveError) return null;
            return prepareOperationCapture(item.archived ? await readArchivedRequest(item) : item);
          })().catch(() => null);
          preparedCaptures.current.set(item, prepared);
        }
        candidates.push({ item, detail: await prepared });
      }
      if (cancelled) return;
      candidates.reverse();
      setCapture(current => {
        if (current.items !== items) return current;
        const operations = correlatePreparedCaptures(candidates, current.operations);
        return { ...current, operations };
      });
    })();
    return () => { cancelled = true; };
  }, [items]);
  const clearRequests = () => {
    recordCodexDiagnostic("capture.cleared", { requestIds: items.map(item => item.id) });
    for (const item of items) clearedThrough.current = Math.min(clearedThrough.current, item.id);
    setCapture({ items: [], operations: {} });
    setSelectedId(null);
    setDetail(null);
    setExportStatus("");
  };
  useEffect(() => {
    for (const summary of operationSummaries(items, operations)) {
      const serialized = JSON.stringify(summary);
      if (loggedOperations.current.get(summary.requestId) !== serialized) {
        loggedOperations.current.set(summary.requestId, serialized);
        recordCodexDiagnostic("continuation.updated", summary);
      }
    }
    const retained = new Set(items.map(item => item.id));
    for (const id of loggedOperations.current.keys()) {
      if (!retained.has(id)) loggedOperations.current.delete(id);
    }
  }, [items, operations]);
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-ide-panel-bg">
    <header ref={toolbarRef} className={`network-monitor-toolbar group/capture flex h-8 shrink-0 items-center gap-1 whitespace-nowrap px-2 text-ui-sm/4 font-semibold ${open ? "border-b border-ide-panel-border" : ""}`}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="mr-auto flex min-w-max items-center gap-1 text-ide-text-primary hover:text-ide-text-on-accent group-data-[compact]/capture:min-w-0">
        {open ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
        <Activity size={14} className="shrink-0" />
        <span className="network-monitor-title shrink-0">Codex 捕获</span>
        <span className="shrink-0 font-normal text-ide-text-muted">({items.length})</span>
      </button>
      <div className="pointer-events-none flex shrink-0 gap-1 opacity-0 transition-opacity group-hover/panel:pointer-events-auto group-hover/panel:opacity-100 [&:has(:focus-visible)]:opacity-100">
        {items.length > 0 && <button
          type="button"
          title="导出当前记录为 Markdown，按用户请求整理并去除重复历史"
          aria-label="导出请求"
          aria-busy={exporting}
          data-allow-keyboard-focus
          tabIndex={0}
          disabled={exporting || exportingLogs}
          onClick={() => void exportRequests()}
          className="flex shrink-0 items-center gap-1 rounded-sm p-1 text-ide-text-secondary enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {exporting ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <FileDown size={14} aria-hidden="true" />}
          <span className="network-monitor-export-label">{exporting ? "导出中…" : "导出请求"}</span>
        </button>}
        <button
          type="button"
          title="汇总代理全过程、相关 Codex 会话和应用日志为 ZIP"
          aria-label="导出日志"
          aria-busy={exportingLogs}
          data-allow-keyboard-focus
          tabIndex={0}
          disabled={!isTauri() || exporting || exportingLogs}
          onClick={() => void exportLogs()}
          className="flex shrink-0 items-center gap-1 rounded-sm p-1 text-ide-text-secondary enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {exportingLogs ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <FileDown size={14} aria-hidden="true" />}
          <span className="network-monitor-export-label">{exportingLogs ? "汇总中…" : "导出日志"}</span>
        </button>
        <button type="button" title="清空面板记录，保留已落盘的诊断日志" aria-label="清空请求记录" data-allow-keyboard-focus tabIndex={0} onClick={clearRequests} className="shrink-0 ide-compact-icon-button text-ide-text-secondary hover:text-ide-text-on-accent"><Trash2 size={14} aria-hidden="true" /></button>
      </div>
    </header>
    {exportStatus && <div role="status" className="px-2 py-1 text-ui-sm/4 text-ide-text-secondary break-all">{exportStatus}</div>}
    <div className={`flex-1 min-h-0 overflow-auto text-ui-xs ${open ? "" : "hidden"}`}>
      <div className="network-monitor-grid text-ide-text-muted sticky top-0 bg-ide-panel-bg"><span>方法</span><span>URL</span><span>HTTP</span><span>响应状态</span><span>网络耗时</span><span title="本行响应结束至工具结果续接请求开始的间隔，包含执行、调度和等待；新用户输入不计入">工具续接间隔</span><span>请求</span><span>响应</span></div>
      {items.map((item) => {
        const operation = operations[item.id] ?? null;
        return <button type="button" key={item.id} onClick={() => { setSelectedId(item.id); setCopyStatus(""); }} aria-label={`查看请求详情 ${item.method} ${item.url}`} className={`network-monitor-grid w-full text-left items-center border-0 transition-colors hover:bg-ide-tab-hover focus-visible:outline focus-visible:outline-ide-accent ${selectedId === item.id ? "bg-ide-selection" : ""}`}>
        <span className="text-ide-link">{item.method}</span><span className="truncate text-ide-text-primary" title={item.url}>{item.url}</span><span className={statusColor(item)}>{item.status ?? (item.inFlight ? "…" : "ERR")}</span><span className={streamColor(item)}>{streamLabel(item)}</span><span className="text-ide-text-secondary">{item.metricsUnavailable ? "--" : `${item.timeMs}ms`}</span><OperationTime details={operation} /><span className="text-ide-text-muted">{item.metricsUnavailable ? "--" : size(item.requestBytes)}</span><span className="text-ide-text-muted">{item.metricsUnavailable ? "--" : size(item.responseBytes)}</span>
      </button>;
      })}
      {!items.length && <div className="space-y-1 p-4 text-center text-ide-text-muted">
        <p>暂无 Codex 请求</p>
        <p>在本机 Codex 终端发送消息，请求和响应会自动显示在这里。</p>
      </div>}
    </div>
    <Dialog.Root open={selectedId !== null} onOpenChange={open => { if (!open) { setSelectedId(null); setDetail(null); } }}>
      <DialogShell purpose="detail" data-allow-text-selection className="network-detail-dialog gap-3 p-4 select-text" aria-describedby="network-detail-description">
        <div className="flex items-center justify-between gap-2 shrink-0">
          <Dialog.Title className="text-ui-title font-semibold">请求详情</Dialog.Title>
          {selected && <button type="button" data-allow-keyboard-focus tabIndex={0} onClick={() => void copyMessage("链接", selected.url)} className="ml-auto flex select-none items-center gap-1 rounded-sm px-2 py-1 text-ui-sm/4 text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent">
            <Copy size={14} aria-hidden="true" />复制链接
          </button>}
          <Dialog.Close aria-label="关闭请求详情" className="ide-compact-icon-button text-ide-text-secondary hover:text-ide-text-on-accent"><X size={14} /></Dialog.Close>
        </div>
        <Dialog.Description id="network-detail-description" className="text-ui-sm/4 text-ide-text-secondary shrink-0">
          {selected && <span className="block break-all text-ide-text-primary">{selected.source === "codex" ? "Codex · " : ""}{selected.method} {selected.url} · {selected.status ?? "ERR"} · {streamLabel(selected)} · {selected.metricsUnavailable ? "网络耗时未记录" : `${selected.timeMs} ms`}</span>}
          来源：Codex 捕获会话。显示请求正文与响应流，认证头已脱敏；正文中的加密字段保留原值。
          {selected?.truncated && <span className="block text-ide-status-yellow">正文超过 16 MiB，面板显示已截断；转发内容不受影响。</span>}
          {selected?.inFlight && <span className="block text-ide-accent">正在接收响应，报文持续更新…</span>}
        </Dialog.Description>
        {selected?.archived && !selectedDetail && <div className="text-ui-sm/4 text-ide-text-secondary">正在从磁盘读取详情…</div>}
        {selectedDetail?.error && <div role="status" className="text-ui-sm/4 text-ide-text-secondary">{selectedDetail.error}</div>}
        {selected?.archiveError && <div role="status" className="text-ui-sm/4 text-ide-text-secondary">{selected.archiveError}</div>}
        {selected && !selected.archiveError && (!selected.archived || selectedDetail?.item) && <NetworkInspector key={selected.id} item={selectedDetail?.item ?? selected} copy={(label, text) => void copyMessage(label, text)} />}
        <div role="status" className="text-ui-sm/4 text-ide-text-secondary shrink-0 min-h-4">{copyStatus}</div>
      </DialogShell>
    </Dialog.Root>
  </div>;
};

function operationSummaries(items: NetworkRequest[], operations: CaptureState["operations"]) {
  return items.flatMap(item => {
    const operation = operations[item.id];
    if (!operation) return [];
    return [{
      requestId: item.id, state: operation.state, reason: operation.reason,
      timeMs: operation.timeMs, callIds: operation.calls.map(call => call.id),
      continuationRequestId: operation.continuationRequestId, matchedCallIds: operation.matchedCallIds,
      responseEndedAt: operation.responseEndedAt, continuationStartedAt: operation.continuationStartedAt,
      matchBasis: operation.matchBasis,
    }];
  });
}
