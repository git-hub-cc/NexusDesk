import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { NetworkRequest } from "../../network/utils/networkMonitor";

type ProxyRecord = Pick<NetworkRequest,
  "id" | "url" | "method" | "status" | "startedAt" | "timeMs" | "failed" | "requestMessage" | "responseMessage" | "requestBytes" | "responseBytes" | "truncated" | "inFlight" | "streamState" | "pingCount" | "attemptNumber" | "archived" | "archiveError">;
type ProxyUpdate = Omit<ProxyRecord, "requestMessage"> & { requestMessage?: string };
type ProxyBatch = { cursor: number; requests: ProxyUpdate[] };
const PROXY_ID_OFFSET = 1_000_000_000_000;

type RequestBody = Pick<NetworkRequest, "requestMessage" | "responseMessage">;

export async function readArchivedRequest(item: NetworkRequest): Promise<NetworkRequest> {
  const { requestMessage, responseMessage } = await invoke<RequestBody>("codex_request_detail", {
    requestId: -item.id - PROXY_ID_OFFSET,
  });
  return { ...item, requestMessage, responseMessage };
}

export function watchCodexProxy(
  onRequest?: (request: NetworkRequest) => void,
  onBatch?: (requests: NetworkRequest[]) => void,
) {
  if (!isTauri()) return () => {};
  let stopped = false;
  let cursor = -1;
  let initializing = true;
  const pending: ProxyBatch[] = [];
  const requests = new Map<number, string>();
  const accept = (batch: ProxyBatch) => {
    if (stopped || batch.cursor <= cursor) return;
    cursor = batch.cursor;
    const updates: NetworkRequest[] = [];
    for (const request of batch.requests) {
      const bodyUnavailable = request.archived || request.archiveError;
      const requestMessage = bodyUnavailable ? "" : request.requestMessage ?? requests.get(request.id) ?? "";
      if (bodyUnavailable) requests.delete(request.id);
      else requests.set(request.id, requestMessage);
      const update: NetworkRequest = {
        ...request, requestMessage, id: -(PROXY_ID_OFFSET + request.id), source: "codex", captureMode: "proxy",
      };
      updates.push(update);
      if (bodyUnavailable) update.responseMessage = "";
      onRequest?.(update);
    }
    onBatch?.(updates);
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
