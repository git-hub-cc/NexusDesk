import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { NetworkRequest } from "./networkMonitor";

type ProxyRecord = Pick<NetworkRequest,
  "id" | "url" | "method" | "status" | "startedAt" | "timeMs" | "failed" | "requestMessage" | "responseMessage" | "requestBytes" | "responseBytes" | "truncated" | "inFlight" | "streamState">;
type ProxyUpdate = Omit<ProxyRecord, "requestMessage"> & { requestMessage?: string };
type ProxyBatch = { cursor: number; requests: ProxyUpdate[] };
export function watchCodexProxy(onRequest: (request: NetworkRequest) => void) {
  if (!isTauri()) return () => {};
  let stopped = false;
  let cursor = -1;
  let initializing = true;
  const pending: ProxyBatch[] = [];
  const requests = new Map<number, string>();
  const accept = (batch: ProxyBatch) => {
    if (stopped || batch.cursor <= cursor) return;
    cursor = batch.cursor;
    for (const request of batch.requests) {
      const requestMessage = request.requestMessage ?? requests.get(request.id) ?? "";
      requests.delete(request.id);
      requests.set(request.id, requestMessage);
      onRequest({ ...request, requestMessage, id: -(1_000_000_000_000 + request.id), source: "codex", captureMode: "proxy" });
    }
    while (requests.size > 12) requests.delete(requests.keys().next().value!);
  };
  const listener = listen<ProxyBatch>("codex-proxy-requests", event => {
    if (initializing) pending.push(event.payload);
    else accept(event.payload);
  });
  void listener.then(async () => {
    if (stopped) return;
    accept(await invoke<ProxyBatch>("codex_proxy_requests", { cursor: null }));
    initializing = false;
    for (const batch of pending) accept(batch);
    pending.length = 0;
  }).catch(error => {
    initializing = false;
    for (const batch of pending) accept(batch);
    pending.length = 0;
    recordCodexDiagnostic("capture.subscribe_failed", { error: String(error) });
  });
  return () => { stopped = true; void listener.then(unlisten => unlisten()).catch(() => {}); requests.clear(); pending.length = 0; };
}

export function recordCodexDiagnostic(kind: string, details: unknown) {
  if (!isTauri()) return;
  void invoke("codex_diagnostic_event", { kind, details }).catch(error => {
    console.warn("Codex 诊断事件记录失败", kind, String(error));
  });
}
