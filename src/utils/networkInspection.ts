export type InspectionRecord = Record<string, unknown>;
export const asRecord = (value: unknown): InspectionRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as InspectionRecord)
    : {};

export type OperationDetails = {
  timeMs: number | null;
  calls: { id: string; name: string; command: string }[];
  state?: "waiting" | "unmatched" | "unavailable" | "confirmed";
  reason?: string;
  continuationRequestId?: number;
  matchedCallIds?: string[];
  responseEndedAt?: number;
  continuationStartedAt?: number;
  matchBasis?: "response_id" | "input_prefix";
};

type NetworkRequest = import("./networkMonitor").NetworkRequest;
export type CaptureState = {
  items: NetworkRequest[];
  operations: Record<number, OperationDetails>;
};

export function updateCapture(state: CaptureState, item: NetworkRequest): CaptureState {
  const candidates = [item, ...state.items.filter(existing => existing.id !== item.id)]
    .sort((a, b) => b.startedAt - a.startedAt || a.id - b.id);
  const operations = { ...state.operations };
  for (const request of candidates) {
    const calls = responseCalls(request);
    if (calls.length) {
      operations[request.id] = { ...operations[request.id], timeMs: operations[request.id]?.timeMs ?? null, calls };
    }
  }
  // 续接记录可能先于前序响应的最终更新到达，更新任意一端时均重新关联。
  for (const request of [...candidates].reverse()) {
    const details = findOperationDetails(request, candidates);
    if (!details) continue;
    const previous = operations[details.sourceRequestId];
    operations[details.sourceRequestId] = {
      ...(previous?.timeMs !== null && previous?.timeMs !== undefined ? previous : details),
      timeMs: previous?.timeMs ?? details.timeMs,
      calls: previous?.calls ?? details.calls,
    };
  }
  for (const request of candidates) {
    const operation = operations[request.id];
    if (!operation) continue;
    if (operation.timeMs !== null) {
      operations[request.id] = { ...operation, state: "confirmed", reason: undefined };
      continue;
    }
    let state: OperationDetails["state"] = "waiting";
    let reason = "尚未捕获匹配的工具结果；网络响应完成不表示工具执行完成。";
    if (request.truncated || request.metricsUnavailable) {
      state = "unavailable";
      reason = request.truncated ? "捕获报文已截断，无法可靠关联续接。" : "未记录时间指标，无法计算间隔。";
    } else if (request.inFlight) {
      reason = "本行响应仍在接收，等待响应结束和工具结果。";
    } else {
      for (const next of [...candidates].reverse()) {
        if (next.id === request.id || next.startedAt < request.startedAt) continue;
        const body = inspectMessage(next.requestMessage).json;
        const responseId = inspectMessage(request.responseMessage).response.id;
        const related = (typeof responseId === "string" && body.previous_response_id === responseId) ||
          (Array.isArray(body.input) && body.input.some(value => {
            const result = asRecord(value);
            return (result.type === "function_call_output" || result.type === "custom_tool_call_output") &&
              operation.calls.some(call => call.id === result.call_id);
          }));
        if (!related) {
          const session = asRecord(inspectMessage(request.requestMessage).json.client_metadata).session_id;
          if (typeof session === "string" && session === asRecord(body.client_metadata).session_id && next.url === request.url) {
            state = "unmatched";
            reason = "已捕获同会话的后续请求，但未发现匹配的工具结果。";
          }
          continue;
        }
        state = next.truncated || next.metricsUnavailable ? "unavailable" : "unmatched";
        reason = continuationFailure(next, request) ?? "未匹配到可靠的续接记录。";
        break;
      }
    }
    operations[request.id] = { ...operation, state, reason };
  }
  const items = candidates.slice(0, 12);
  const retained = new Set(items.map(request => request.id));
  for (const id of Object.keys(operations)) {
    if (!retained.has(Number(id))) delete operations[Number(id)];
  }
  return { items, operations };
}

export function findOperationDetails(
  current: import("./networkMonitor").NetworkRequest,
  candidates: import("./networkMonitor").NetworkRequest[],
): (OperationDetails & { sourceRequestId: number }) | null {
  const earlier = candidates.filter(item => item.id !== current.id && item.startedAt <= current.startedAt)
    .sort((a, b) => b.startedAt - a.startedAt || b.id - a.id);
  for (const previous of earlier) {
    const details = operationDetails(current, previous);
    if (details) return { ...details, sourceRequestId: previous.id };
  }
  return null;
}

export function operationDetails(
  current: import("./networkMonitor").NetworkRequest,
  previous?: import("./networkMonitor").NetworkRequest,
): OperationDetails | null {
  if (!previous || continuationFailure(current, previous)) return null;
  const calls = responseCalls(previous);
  const body = inspectMessage(current.requestMessage).json;
  const before = inspectMessage(previous.requestMessage).json;
  const input = (body.input as unknown[]).slice(typeof body.previous_response_id === "string" ? 0 : (before.input as unknown[]).length);
  const results = new Set(input.flatMap(item => {
    const record = asRecord(item);
    return (record.type === "function_call_output" || record.type === "custom_tool_call_output") ? [record.call_id] : [];
  }));
  return {
    timeMs: Math.max(0, current.startedAt - previous.startedAt - previous.timeMs),
    calls: calls.filter(call => results.has(call.id)),
    continuationRequestId: current.id,
    matchedCallIds: calls.filter(call => results.has(call.id)).map(call => call.id),
    responseEndedAt: previous.startedAt + previous.timeMs,
    continuationStartedAt: current.startedAt,
    matchBasis: typeof body.previous_response_id === "string" ? "response_id" : "input_prefix",
  };
}

function continuationFailure(current: NetworkRequest, previous: NetworkRequest): string | null {
  if (previous.inFlight) return "前序响应仍在接收。";
  if (previous.metricsUnavailable || current.metricsUnavailable) return "未记录时间指标，无法计算间隔。";
  if (previous.truncated || current.truncated) return "捕获报文已截断，无法可靠关联续接。";
  const before = inspectMessage(previous.requestMessage).json;
  const after = inspectMessage(current.requestMessage).json;
  const response = inspectMessage(previous.responseMessage);
  const sessionBefore = asRecord(before.client_metadata).session_id;
  const sessionAfter = asRecord(after.client_metadata).session_id;
  if (typeof sessionBefore === "string" && typeof sessionAfter === "string" && sessionBefore !== sessionAfter) return "会话标识不同。";
  if (!Array.isArray(after.input)) return "续接请求缺少输入列表。";
  const input = after.input;
  let added: unknown[];
  if (typeof after.previous_response_id === "string" && after.previous_response_id !== response.response.id) return "前序响应 ID 不匹配。";
  if (typeof after.previous_response_id === "string" && after.previous_response_id === response.response.id) {
    added = after.input;
  } else {
    if (previous.url !== current.url) return "端点不同，且缺少明确的响应 ID 关联。";
    if (sessionBefore !== sessionAfter) return "会话信息不完整，且缺少明确的响应 ID 关联。";
    if (!Array.isArray(before.input) || after.input.length <= before.input.length ||
        !sameInputPrefix(before.input, input)) return "输入历史前缀发生变化，无法确认续接。";
    added = after.input.slice(before.input.length);
  }
  // 仅统计工具调用的续接请求，避免把用户输入间隔或无法确认的请求计为操作耗时。
  if (added.some(item => asRecord(item).role === "user")) return "包含新的用户输入，不计入工具续接间隔。";
  const calls = responseCalls(previous);
  const results = new Set(added.flatMap(item => {
    const record = asRecord(item);
    return (record.type === "function_call_output" || record.type === "custom_tool_call_output") && typeof record.call_id === "string" ? [record.call_id] : [];
  }));
  const matched = calls.filter(call => results.has(call.id));
  return matched.length ? null : "未发现匹配的工具调用 ID。";
}

export function operationLabel(details: OperationDetails): string {
  if (details.timeMs !== null) return `${details.timeMs}ms`;
  if (details.state === "unavailable") return "无法计算";
  if (details.state === "unmatched") return "续接未匹配";
  return "等待工具结果";
}

function responseCalls(request: NetworkRequest): OperationDetails["calls"] {
  const seen = new Set<string>();
  return responseItems(inspectMessage(request.responseMessage))
    .map(item => asRecord(item.value))
    .filter(item => item.type === "function_call" || item.type === "custom_tool_call")
    .filter(item => {
      if (typeof item.call_id !== "string" || seen.has(item.call_id)) return false;
      seen.add(item.call_id);
      return true;
    }).map(call => {
      const raw = call.arguments ?? call.input;
      const decoded = typeof raw === "string" ? decodeJson(raw) : raw;
      const args = asRecord(decoded);
      const command = args.cmd ?? args.command;
      const name = typeof call.name === "string" ? call.name : "未知工具";
      const script = typeof decoded === "string" ? decoded : typeof args.code === "string" ? args.code : null;
      return {
        id: call.call_id as string,
        name,
        command: script ?? (typeof command === "string" ? command
          : typeof decoded === "string" ? decoded : JSON.stringify(decoded, null, 2) ?? "无参数"),
      };
    });
}

export function decodeJson(source: string): unknown {
  let value: unknown = source;
  for (let layer = 0; layer < 8 && typeof value === "string"; layer++) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  return value;
}

export type StreamEvent = {
  index: number;
  type: string;
  data: string;
  value: InspectionRecord;
  incomplete: boolean;
};
// 报文不可变，复用解析结果；限制条目与原文总量，避免长期保留大图。
const inspectionCache = new Map<string, ReturnType<typeof parseMessage>>();
let inspectionBytes = 0;
const prefixCache = new WeakMap<unknown[], WeakMap<unknown[], boolean>>();

function sameInputPrefix(before: unknown[], after: unknown[]) {
  let matches = prefixCache.get(before);
  if (!matches) { matches = new WeakMap(); prefixCache.set(before, matches); }
  const cached = matches.get(after);
  if (cached !== undefined) return cached;
  const equal = before.every((item, index) => JSON.stringify(item) === JSON.stringify(after[index]));
  matches.set(after, equal);
  return equal;
}

export function inspectMessage(message: string) {
  const cached = inspectionCache.get(message);
  if (cached) {
    inspectionCache.delete(message);
    inspectionCache.set(message, cached);
    return cached;
  }
  const parsed = parseMessage(message);
  inspectionCache.set(message, parsed);
  inspectionBytes += message.length * 2;
  while (inspectionCache.size > 32 || inspectionBytes > 64 * 1024 * 1024) {
    const oldest = inspectionCache.keys().next().value!;
    inspectionBytes -= oldest.length * 2;
    inspectionCache.delete(oldest);
  }
  return parsed;
}

function parseMessage(message: string) {
  let text = message;
  if (!/\r?\n\r?\n/.test(text)) {
    const decoded = decodeJson(text);
    if (typeof decoded === "string") text = decoded;
  }
  const separator = /\r?\n\r?\n/.exec(text);
  const head = separator ? text.slice(0, separator.index) : "";
  const body = separator
    ? text.slice(separator.index + separator[0].length)
    : text;
  const [startLine = "", ...lines] = head.split(/\r?\n/);
  const headers = lines.flatMap((line) => {
    const colon = line.indexOf(":");
    return colon < 0
      ? []
      : [{ name: line.slice(0, colon), value: line.slice(colon + 1).trim() }];
  });
  const isStream =
    headers.some(
      (h) =>
        h.name.toLowerCase() === "content-type" &&
        /text\/event-stream/i.test(h.value),
    ) || /^(?:event|data):/m.test(body);
  const events: StreamEvent[] = [];
  if (isStream) {
    const blocks = body.replace(/\r\n?/g, "\n").split(/\n\n+/);
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split("\n");
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      const value = asRecord(decodeJson(data));
      const event = lines
        .find((line) => line.startsWith("event:"))
        ?.slice(6)
        .trim();
      events.push({
        index: events.length,
        type:
          event ||
          String(value.type || (data === "[DONE]" ? "done" : "message")),
        data,
        value,
        incomplete:
          i === blocks.length - 1 &&
          !/\n\n$/.test(body.replace(/\r\n?/g, "\n")),
      });
    }
  }
  const json = asRecord(decodeJson(body));
  let response = json;
  for (const event of events) {
    if (event.value.response)
      response = { ...response, ...asRecord(event.value.response) };
  }
  const usage = asRecord(response.usage);
  return { startLine, headers, body, json, isStream, events, response, usage };
}

export type ReadableItem = {
  role: string;
  type: string;
  text: string;
  value: unknown;
};
export function readableItems(value: unknown): ReadableItem[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    const content = record.content;
    const parts = Array.isArray(content)
      ? content
      : Array.isArray(record.summary)
        ? record.summary
        : [];
    const text =
      typeof content === "string"
        ? content
        : parts
            .map((part) => {
              const p = asRecord(part);
              return typeof p.text === "string"
                ? p.text
                : typeof p.refusal === "string"
                  ? p.refusal
                  : JSON.stringify(part, null, 2);
            })
            .join("\n\n") ||
          String(record.arguments ?? record.output ?? record.text ?? "");
    return {
      role: String(record.role || record.name || record.type || "message"),
      type: String(record.type || "message"),
      text,
      value: item,
    };
  });
}

export function responseItems(
  message: ReturnType<typeof inspectMessage>,
): ReadableItem[] {
  const final = readableItems(message.response.output);
  if (final.length) return final;
  // 按输出项和内容部分对增量分组，避免并发输出相互混淆。
  const deltas = new Map<string, ReadableItem>();
  const completed = new Map<string, ReadableItem>();
  for (const event of message.events) {
    if (event.type === "response.output_item.done") {
      const record = asRecord(event.value.item);
      const item = readableItems([record])[0];
      const id = String(record.id ?? event.value.output_index ?? 0);
      completed.set(id, item);
      continue;
    }
    if (
      !/\.(?:delta|done)$/.test(event.type) ||
      !/(?:output_text|refusal|reasoning.*text|function_call_arguments)\./.test(
        event.type,
      )
    )
      continue;
    const key = `${event.value.item_id ?? event.value.output_index ?? 0}/${event.value.content_index ?? event.value.summary_index ?? 0}/${event.type.replace(/\.(delta|done)$/, "")}`;
    const item = deltas.get(key) ?? {
      role: "assistant",
      type: event.type.replace(/\.(delta|done)$/, ""),
      text: "",
      value: {},
    };
    if (typeof event.value.delta === "string") item.text += event.value.delta;
    else if (typeof event.value.text === "string") item.text = event.value.text;
    deltas.set(key, item);
  }
  return [
    ...completed.values(),
    ...[...deltas.entries()]
      .filter(([key]) => !completed.has(key.split("/")[0]))
      .map(([, item]) => item),
  ];
}
