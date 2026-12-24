import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy } from "lucide-react";
import type { OperationDetails } from "@/features/network/utils/networkInspection";
import { operationLabel } from "@/features/network/utils/networkInspection";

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
  if (!details) return <span className="text-ide-text-secondary" title="本行响应中未发现工具调用">--</span>;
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
      className="text-ide-text-secondary cursor-help focus-visible:outline focus-visible:outline-ide-accent">
      {operationLabel(details)}
    </span>
    {position && createPortal(<div id={id} role="tooltip"
      onMouseEnter={keepOpen} onMouseLeave={close}
      onFocus={keepOpen} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onClick={event => event.stopPropagation()}
      style={position}
      className="fixed z-modal-overlay w-[420px] max-w-[calc(100vw-16px)] max-h-[280px] overflow-auto rounded-sm border border-ide-panel-border bg-ide-panel-bg p-3 text-ui-sm/4 text-ide-text-primary shadow-popover whitespace-normal">
      <div className="font-semibold">工具续接间隔：{operationLabel(details)} · {details.calls.length} 项操作</div>
      {details.reason && <p className="mt-1 text-ide-text-secondary">{details.reason}</p>}
      <p className="mt-1 text-ide-text-muted">命令来自本行响应。耗时为本行响应结束至首个匹配的工具结果续接请求开始的间隔，包含执行、调度和等待，不代表每条命令的独立执行时间。</p>
      <ol className="mt-2 space-y-2">
        {details.calls.map((call, index) => <li key={call.id}>
          <div className="text-ide-link">{index + 1}. {call.name}</div>
          <div className="mt-1 flex items-start gap-2">
            <button type="button" title="复制命令" aria-label={`复制第 ${index + 1} 条命令`}
              onClick={() => void copyCommand(call.id, call.command)}
              className="shrink-0 rounded-sm p-1 text-ide-text-secondary hover:text-ide-text-on-accent focus-visible:outline focus-visible:outline-ide-accent">
              {copyResult?.id === call.id && copyResult.success ? <Check size={13} /> : <Copy size={13} />}
            </button>
            <pre className="min-w-0 whitespace-pre-wrap break-all font-mono">{call.command.length > 1200 ? `${call.command.slice(0, 1200)}…\n（完整参数请查看本行请求的响应详情）` : call.command}</pre>
          </div>
          {copyResult?.id === call.id && <div role="status" className="mt-1 text-ide-text-secondary">{copyResult.success ? "已复制命令" : "复制失败，请重试"}</div>}
        </li>)}
      </ol>
    </div>, document.body)}
  </>;
}
