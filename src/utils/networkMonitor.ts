export type NetworkRequest = {
  streamState?: "receiving" | "completed" | "closed" | "error" | "unconfirmed";
  pingCount?: number;
  attemptNumber?: number;
  source?: "codex"; captureMode?: "logs" | "proxy"; metricsUnavailable?: boolean; truncated?: boolean; inFlight?: boolean;
  id: number; url: string; method: string; status: number | null; timeMs: number;
  requestBytes: number; responseBytes: number; startedAt: number; failed?: boolean;
  requestMessage: string; responseMessage: string;
  archived?: boolean;
  archiveError?: string;
};
