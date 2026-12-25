import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";

interface DesktopCliRequest {
  id: string;
  module: string;
  action: string;
  args: unknown;
}

type DesktopCliHandler = (action: string, args: unknown) => Promise<unknown>;

export class CliError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function listenDesktopCli(handlers: ReadonlyMap<string, DesktopCliHandler>) {
  if (!isTauri()) return;
  let disposed = false;
  const listening = getCurrentWebview().listen<DesktopCliRequest>("nexusdesk-cli-request", async ({ payload }) => {
    if (disposed) return;
    let result: unknown;
    try {
      const handler = handlers.get(payload.module);
      if (!handler) throw new CliError("INVALID_ARGUMENT", "未知桌面模块");
      result = { ok: true, data: await handler(payload.action, payload.args) };
    } catch (error) {
      result = {
        ok: false,
        error: {
          code: error instanceof CliError ? error.code : "UPSTREAM_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    await invoke("cli_reply", { id: payload.id, result }).catch(console.error);
  });
  void listening.catch(console.error);
  return () => {
    disposed = true;
    void listening.then(unlisten => unlisten()).catch(console.error);
  };
}
