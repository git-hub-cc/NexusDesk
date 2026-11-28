import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy } from "lucide-react";
import type { OperationDetails } from "@/utils/networkInspection";

export function OperationTime({ details }: { details: OperationDetails | null }) {
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [copyResult, setCopyResult] = useState<{ id: string; success: boolean } | null>(null);
  const copyCommand = async (callId: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopyResult({ id: callId, success: true });
    } catch {
      setCopyResult({ id: callId, success: false });
    }
  };
  const keepOpen = () => clearTimeout(timer.current);
  const close = () => {
    keepOpen();
    timer.current = setTimeout(() => {
      setPosition(null);
      setCopyResult(null);
    }, 150);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!position) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPosition(null);
    };
    const onResize = () => setPosition(null);
    window.addEventListener("keydown", dismiss);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", dismiss);
      window.removeEventListener("resize", onResize);
    };
  }, [position]);
  if (!details) return <span className="text-gray-400" title="未找到可确认的工具续接记录">--</span>;
  const show = (element: HTMLElement) => {
    keepOpen();
    const rect = element.getBoundingClientRect();
    setPosition({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 440)),
      top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 300)),
    });
  };
  return <>
    <span tabIndex={0} aria-describedby={position ? id : undefined}
      onMouseEnter={event => show(event.currentTarget)} onMouseLeave={close}
      onFocus={event => show(event.currentTarget)} onBlur={close}
      className="text-gray-400 cursor-help focus-visible:outline focus-visible:outline-ide-accent">
      {details.timeMs}ms
    </span>
    {position && createPortal(<div id={id} role="tooltip"
      onMouseEnter={keepOpen} onMouseLeave={close}
      onFocus={keepOpen} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onClick={event => event.stopPropagation()}
      style={position}
      className="fixed z-[100] w-[420px] max-w-[calc(100vw-16px)] max-h-[280px] overflow-auto rounded border border-ide-panel-border bg-ide-panel-bg p-3 text-xs text-gray-300 shadow-xl whitespace-normal">
      <div className="font-semibold">操作耗时：{details.timeMs} ms · {details.calls.length} 项操作</div>
      <p className="mt-1 text-gray-500">上次响应结束至本次请求开始的间隔，包含执行、调度和等待。</p>
      <ol className="mt-2 space-y-2">
        {details.calls.map((call, index) => <li key={call.id}>
          <div className="text-blue-300">{index + 1}. {call.name}</div>
          <div className="mt-1 flex items-start gap-2">
            <button type="button" disabled={call.copyText === undefined} title={call.copyError ?? "复制 PowerShell 命令"} aria-label={`复制第 ${index + 1} 条 PowerShell 命令`}
              onClick={() => void copyCommand(call.id, call.copyText ?? "")}
              className="disabled:opacity-40 shrink-0 rounded p-1 text-gray-400 hover:text-white focus-visible:outline focus-visible:outline-ide-accent">
              {copyResult?.id === call.id && copyResult.success ? <Check size={13} /> : <Copy size={13} />}
            </button>
            <pre className="min-w-0 whitespace-pre-wrap break-all font-mono">{call.command.length > 1200 ? `${call.command.slice(0, 1200)}…\n（完整参数请查看前序请求的响应详情）` : call.command}</pre>
          </div>
          {call.copyError && <div className="mt-1 text-gray-400">{call.copyError}</div>}
          {copyResult?.id === call.id && <div role="status" className="mt-1 text-gray-400">{copyResult.success ? "已复制 PowerShell 命令" : "复制失败，请重试"}</div>}
        </li>)}
      </ol>
    </div>, document.body)}
  </>;
}
