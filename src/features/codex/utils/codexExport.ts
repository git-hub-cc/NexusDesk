import { invoke } from "@tauri-apps/api/core";
import type { NetworkRequest } from "../../network/utils/networkMonitor";
import type { OperationDetails } from "../../network/utils/networkInspection";

export function exportCodexMarkdown(
  items: NetworkRequest[],
  operations: Record<number, OperationDetails> = {},
): Promise<{ content: string; warnings: string[] }> {
  return invoke("codex_export_markdown", { items, operations });
}
