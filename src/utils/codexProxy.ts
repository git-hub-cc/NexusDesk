import { invoke, isTauri } from "@tauri-apps/api/core";
import type { NetworkRequest } from "./networkMonitor";

type ProxyRecord = Pick<NetworkRequest,
  "id" | "url" | "method" | "status" | "startedAt" | "timeMs" | "failed" | "requestMessage" | "responseMessage" | "requestBytes" | "responseBytes" | "truncated" | "inFlight" | "streamState">;
type ProxyUpdate = Omit<ProxyRecord, "requestMessage"> & { requestMessage?: string };
type ProxyBatch = { cursor: number; requests: ProxyUpdate[] };
type CaptureRoute = { proxyBaseUrl: string; providerId: string };

export async function prepareCodexLaunch(command: string) {
  const launch = /^\s*(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))(?=\s|$)/.exec(command);
  const executable = launch?.[1] ?? launch?.[2] ?? launch?.[3];
  if (!launch || !executable || !/(?:^|[\\/])codex(?:-[\w-]+-pc-windows-msvc)?(?:\.(?:exe|cmd|ps1))?$/i.test(executable) || !isTauri()) {
    return command;
  }
  const { providerId, proxyBaseUrl } = await invoke<CaptureRoute>("codex_proxy_start");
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
  const poll = async () => {
    try {
      const batch = await invoke<ProxyBatch>("codex_proxy_requests", { cursor: cursor ?? null });
      if (stopped) return;
      cursor = batch.cursor;
      for (const request of batch.requests) {
        const requestMessage = request.requestMessage ?? requests.get(request.id) ?? "";
        requests.delete(request.id);
        requests.set(request.id, requestMessage);
        onRequest({ ...request, requestMessage, id: -(1_000_000_000_000 + request.id), source: "codex", captureMode: "proxy" });
      }
      while (requests.size > 12) requests.delete(requests.keys().next().value!);
    } catch { /* 下次轮询继续读取。 */ }
    if (!stopped) timer = setTimeout(() => void poll(), 500);
  };
  void poll();
  return () => { stopped = true; clearTimeout(timer); requests.clear(); };
}
