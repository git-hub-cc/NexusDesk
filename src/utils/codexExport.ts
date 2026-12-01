import { invoke } from "@tauri-apps/api/core";
import type { NetworkRequest } from "./networkMonitor";
import type { OperationDetails } from "./networkInspection";

export function exportCodexMarkdown(
  items: NetworkRequest[],
  operations: Record<number, OperationDetails> = {},
): Promise<string> {
  return invoke<string>("codex_export_markdown", { items, operations });
}
