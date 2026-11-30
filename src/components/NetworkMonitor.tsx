import React, { useEffect, useState } from "react";
import { Download, Trash2, X } from "lucide-react";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { type NetworkRequest } from "@/utils/networkMonitor";
import { NetworkInspector } from "./NetworkInspector";
import { type CaptureState, updateCapture } from "@/utils/networkInspection";
import { OperationTime } from "./OperationTime";
import { watchCodexProxy } from "@/utils/codexProxy";
import { exportCodexMarkdown } from "@/utils/codexExport";

const size = (value: number) => value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;

const statusColor = (item: NetworkRequest) => {
  if (item.inFlight) return "text-ide-accent";
  if (item.status === null) return "text-gray-400";
  if (item.status >= 400) return "text-red-400";
  return "text-green-400";
};

const streamLabel = (item: NetworkRequest) => ({
  receiving: "接收中", completed: "已完成", closed: "客户端关闭", error: "异常", unconfirmed: "完成未确认",
}[item.streamState ?? (item.inFlight ? "receiving" : item.failed ? "error" : "completed")]);

const streamColor = (item: NetworkRequest) => item.streamState === "closed" || item.streamState === "unconfirmed"
  ? "text-amber-400" : item.failed ? "text-red-400" : item.inFlight ? "text-ide-accent" : "text-green-400";

export const NetworkMonitor: React.FC = () => {
  const [{ items, operations }, setCapture] = useState<CaptureState>({ items: [], operations: {} });
  const [selected, setSelected] = useState<NetworkRequest | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState("");
  const exportRequests = async () => {
    setExporting(true);
    setExportStatus("");
    try {
      const content = exportCodexMarkdown(items, operations);
      const filename = `codex-requests-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
      if (isTauri()) {
        const path = await save({ title: "导出 Codex 请求", defaultPath: filename, filters: [{ name: "Markdown", extensions: ["md"] }] });
        if (!path) return;
        await invoke("write_file", { path, content });
      } else {
        const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setExportStatus(`已导出 ${items.length} 条请求`);
    } catch (error) {
      setExportStatus(`导出失败：${String(error)}`);
    } finally { setExporting(false); }
  };
  const copyMessage = async (label: string, message: string) => {
    try { await navigator.clipboard.writeText(message); setCopyStatus(`${label}已复制`); }
    catch { setCopyStatus("复制失败，请选中报文手动复制"); }
  };
  useEffect(() => watchCodexProxy(item => {
    setCapture(current => updateCapture(current, item));
    setSelected(current => current?.id === item.id ? item : current);
  }), []);
  return <div className="group/panel flex flex-col h-full w-full bg-ide-panel-bg">
    <div className="flex items-center gap-1 pl-6 pr-2 py-1 border-b border-ide-panel-border text-xs font-semibold">
      请求记录 <span className="text-gray-500 font-normal">({items.length})</span>
      <button type="button" title="导出当前记录为 Markdown，按用户请求整理并去除重复历史" aria-label="导出请求" disabled={!items.length || exporting} onClick={() => void exportRequests()} className="ml-auto flex items-center gap-1 p-1 text-gray-400 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"><Download size={13} /><span>{exporting ? "导出中…" : "导出请求"}</span></button>
      <button type="button" title="清空记录" onClick={() => { setCapture({ items: [], operations: {} }); setSelected(null); setExportStatus(""); }} className="p-1 text-gray-400 hover:text-white"><Trash2 size={13} /></button>
    </div>
    {exportStatus && <div role="status" className="px-2 py-1 text-xs text-gray-400 break-all">{exportStatus}</div>}
    <div className="flex-1 min-h-0 overflow-auto text-[11px]">
      <div className="grid min-w-[640px] whitespace-nowrap grid-cols-[42px_minmax(100px,1fr)_42px_90px_80px_80px_72px_72px] gap-1 px-2 py-2 text-gray-500 sticky top-0 bg-ide-panel-bg"><span>方法</span><span>URL</span><span>HTTP</span><span>响应状态</span><span>网络耗时</span><span title="本行响应结束至工具结果续接请求开始的间隔，包含执行、调度和等待；新用户输入不计入">工具续接间隔</span><span>请求</span><span>响应</span></div>
      {items.map((item) => {
        const operation = operations[item.id] ?? null;
        return <button type="button" key={item.id} onClick={() => { setSelected(item); setCopyStatus(""); }} aria-label={`查看请求详情 ${item.method} ${item.url}`} className={`grid w-full text-left min-w-[640px] whitespace-nowrap grid-cols-[42px_minmax(100px,1fr)_42px_90px_80px_80px_72px_72px] gap-1 items-center px-2 py-2 border-0 transition-colors hover:bg-ide-tab-hover focus-visible:outline focus-visible:outline-ide-accent ${selected?.id === item.id ? "bg-ide-selection" : ""}`}>
        <span className="text-blue-300">{item.method}</span><span className="truncate text-gray-300" title={item.url}>{item.url}</span><span className={statusColor(item)}>{item.status ?? (item.inFlight ? "…" : "ERR")}</span><span className={streamColor(item)}>{streamLabel(item)}</span><span className="text-gray-400">{item.metricsUnavailable ? "--" : `${item.timeMs}ms`}</span><OperationTime details={operation} /><span className="text-gray-500">{item.metricsUnavailable ? "--" : size(item.requestBytes)}</span><span className="text-gray-500">{item.metricsUnavailable ? "--" : size(item.responseBytes)}</span>
      </button>;
      })}
      {!items.length && <div className="space-y-1 p-4 text-center text-gray-500">
        <p>暂无 Codex 请求</p>
        <p>在本机 Codex 终端发送消息，请求和响应会自动显示在这里。</p>
      </div>}
    </div>
    <Dialog.Root open={selected !== null} onOpenChange={open => { if (!open) setSelected(null); }}>
      <DialogShell purpose="detail" className="network-detail-dialog gap-3 p-4" aria-describedby="network-detail-description">
        <div className="flex items-center justify-between gap-2 shrink-0">
          <Dialog.Title className="text-sm font-semibold">请求详情</Dialog.Title>
          <Dialog.Close aria-label="关闭请求详情" className="p-1 text-gray-400 hover:text-white"><X size={16} /></Dialog.Close>
        </div>
        <Dialog.Description id="network-detail-description" className="text-xs text-gray-400 shrink-0">
          {selected && <span className="block break-all text-gray-200">{selected.source === "codex" ? "Codex · " : ""}{selected.method} {selected.url} · {selected.status ?? "ERR"} · {streamLabel(selected)} · {selected.metricsUnavailable ? "网络耗时未记录" : `${selected.timeMs} ms`}</span>}
          来源：Codex 捕获会话。显示请求正文与响应流，认证头已脱敏；正文中的加密字段保留原值。
          {selected?.truncated && <span className="block text-amber-400">正文超过 16 MiB，面板显示已截断；转发内容不受影响。</span>}
          {selected?.inFlight && <span className="block text-ide-accent">正在接收响应，报文持续更新…</span>}
        </Dialog.Description>
        {selected && <NetworkInspector key={selected.id} item={selected} copy={(label, text) => void copyMessage(label, text)} />}
        <div role="status" className="text-xs text-gray-400 shrink-0 min-h-4">{copyStatus}</div>
      </DialogShell>
    </Dialog.Root>
  </div>;
};
