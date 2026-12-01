import { invoke, isTauri } from "@tauri-apps/api/core";
import type { NetworkRequest } from "./networkMonitor";

type ProxyRecord = Pick<NetworkRequest,
  "id" | "url" | "method" | "status" | "startedAt" | "timeMs" | "failed" | "requestMessage" | "responseMessage" | "requestBytes" | "responseBytes" | "truncated" | "inFlight" | "streamState">;
type ProxyUpdate = Omit<ProxyRecord, "requestMessage"> & { requestMessage?: string };
type ProxyBatch = { cursor: number; requests: ProxyUpdate[] };
type CaptureRoute = { proxyBaseUrl: string; providerId: string };

export async function prepareCodexLaunch(command: string, sessionId?: string) {
  const launch = /^\s*(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))(?=\s|$)/.exec(command);
  const executable = launch?.[1] ?? launch?.[2] ?? launch?.[3];
  if (!launch || !executable || !/(?:^|[\\/])codex(?:-[\w-]+-pc-windows-msvc)?(?:\.(?:exe|cmd|ps1))?$/i.test(executable) || !isTauri()) {
    return command;
  }
  const { providerId, proxyBaseUrl } = await invoke<CaptureRoute>("codex_proxy_start", { sessionId: sessionId ?? null });
  if (!/^[a-zA-Z0-9_-]+$/.test(providerId) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(proxyBaseUrl)) {
    throw new Error("Codex 捕获代理配置无效");
  }
  const providerKey = `model_providers.${providerId}`;
  const overrides = providerId === "openai"
    ? `-c 'openai_base_url="${proxyBaseUrl}"'`
    : `-c '${providerKey}.base_url="${proxyBaseUrl}"' -c '${providerKey}.supports_websockets=false'`;
  return `${launch[0]} ${overrides}${command.slice(launch[0].length)}`;
}

export function watchCodexProxy(onRequest: (request: NetworkRequest) => void) {
  if (!isTauri()) return () => {};
  let stopped = false;
  let cursor: number | undefined;
  const requests = new Map<number, string>();
  let timer: ReturnType<typeof setTimeout>;
  let failures = 0;
  const poll = async () => {
    try {
      const batch = await invoke<ProxyBatch>("codex_proxy_requests", { cursor: cursor ?? null });
      if (stopped) return;
      if (failures) {
        recordCodexDiagnostic("capture.poll_recovered", { failures, cursor: batch.cursor });
        failures = 0;
      }
      cursor = batch.cursor;
      for (const request of batch.requests) {
        const requestMessage = request.requestMessage ?? requests.get(request.id) ?? "";
        if (!requestMessage) recordCodexDiagnostic("capture.missing_request", { requestId: request.id, cursor });
        requests.delete(request.id);
        requests.set(request.id, requestMessage);
        onRequest({ ...request, requestMessage, id: -(1_000_000_000_000 + request.id), source: "codex", captureMode: "proxy" });
      }
      while (requests.size > 12) requests.delete(requests.keys().next().value!);
    } catch (error) {
      if (!stopped) {
        failures++;
        if (failures === 1 || failures % 20 === 0) {
          recordCodexDiagnostic("capture.poll_failed", { failures, cursor, error: String(error) });
        }
      }
    }
    if (!stopped) timer = setTimeout(() => void poll(), 500);
  };
  void poll();
  return () => { stopped = true; clearTimeout(timer); requests.clear(); };
}

export function recordCodexDiagnostic(kind: string, details: unknown) {
  if (!isTauri()) return;
  void invoke("codex_diagnostic_event", { kind, details }).catch(error => {
    console.warn("Codex 诊断事件记录失败", kind, String(error));
  });
}
