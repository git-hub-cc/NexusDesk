import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { showError, showMessage } from "@/utils/dialogs";

type OcrStatus =
  | { status: "preparing" | "recognizing" }
  | { status: "downloading"; percent: number }
  | { status: "error"; message: string; retry?: boolean }
  | { status: "done"; text: string; copied: boolean };

export function ScreenshotOcrStatus() {
  const [status, setStatus] = useState<OcrStatus | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const listeners = [
      listen<OcrStatus>("capture-ocr", ({ payload }) => {
        if (disposed) return;
        setStatus(payload.status === "done" && payload.copied ? null : payload);
      }),
      listen<string>("capture-ocr-busy", ({ payload }) => {
        if (!disposed) showMessage(payload, "截图 OCR");
      }),
    ];
    for (const listener of listeners) void listener.catch(console.error);
    return () => {
      disposed = true;
      for (const listener of listeners) void listener.then(stop => stop(), () => {});
    };
  }, []);

  if (!status) return null;
  const title = {
    preparing: "正在准备截图 OCR",
    recognizing: "正在识别截图",
    downloading: "正在下载 OCR 模型",
    error: "截图 OCR 失败",
    done: "截图文字已识别",
  }[status.status];
  const buttonClass = "rounded-sm px-2 py-1 hover:bg-ide-hover";
  const dismissible = status.status === "error" || status.status === "done";

  return (
    <div className="fixed bottom-4 right-4 z-workspace-overlay w-80 rounded-sm border border-ide-panel-border bg-ide-panel-bg p-3 text-ui-sm/4 shadow-popover">
      <div className="flex items-center justify-between gap-2">
        <span role={status.status === "error" ? "alert" : "status"}>{title}</span>
        {dismissible && <button className={buttonClass} onClick={() => setStatus(null)}>关闭</button>}
      </div>
      {status.status === "downloading" && (
        <div className="mt-2 flex items-center gap-2">
          <progress className="min-w-0 flex-1 accent-ide-accent" aria-label={title} max={100} value={status.percent} />
          <span>{status.percent}%</span>
        </div>
      )}
      {status.status === "error" && (
        <>
          <p className="mt-2 break-words text-ide-status-red">{status.message}</p>
          {status.retry && (
            <button className={buttonClass} onClick={() => {
              setStatus({ status: "preparing" });
              void invoke("capture_retry_ocr").catch(error => setStatus({ ...status, message: String(error) }));
            }}>重试</button>
          )}
        </>
      )}
      {status.status === "done" && (
        <>
          <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">{status.text || "未识别到文字。"}</p>
          {status.text && (
            <button className={buttonClass} onClick={() => {
              void navigator.clipboard.writeText(status.text).then(() => setStatus(null), error => showError(String(error)));
            }}>复制文字</button>
          )}
        </>
      )}
    </div>
  );
}
