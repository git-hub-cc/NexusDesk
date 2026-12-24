export type InspectionRecord = Record<string, unknown>;
export const asRecord = (value: unknown): InspectionRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as InspectionRecord)
    : {};

export type OperationDetails = {
  timeMs: number | null;
  calls: { id: string; name: string; command: string }[];
  state?: "waiting" | "unmatched" | "unavailable" | "confirmed" | "excluded";
  reason?: string;
  continuationRequestId?: number;
  matchedCallIds?: string[];
  responseEndedAt?: number;
  continuationStartedAt?: number;
  matchBasis?: "response_id" | "input_prefix";
};

type NetworkRequest = import("./networkMonitor").NetworkRequest;
type MessageInspector = typeof inspectMessage;
type InspectedMessage = ReturnType<MessageInspector>;
export type CaptureState = {
  items: NetworkRequest[];
  operations: Record<number, OperationDetails>;
};

export function updateCapture(state: CaptureState, item: NetworkRequest): CaptureState {
  const candidates = [item, ...state.items.filter(existing => existing.id !== item.id)]
    .sort((a, b) => b.startedAt - a.startedAt || a.id - b.id);
  const operations = correlateCaptures(candidates, state.operations);
  const items = candidates.slice(0, 12);
  const retained = new Set(items.map(request => request.id));
  for (const id of Object.keys(operations)) {
    if (!retained.has(Number(id))) delete operations[Number(id)];
  }
  return { items, operations };
}

export function correlateCaptures(
  candidates: NetworkRequest[],
  previousOperations: CaptureState["operations"],
  inspect: MessageInspector = inspectMessage,
) {
  const operations = { ...previousOperations };
  const sources = new Map<string, NetworkRequest[]>();
  const continuations = new Map<string, NetworkRequest[]>();
  const sessions = new Map<string, NetworkRequest>();
  const related = new Map<number, { sourceKeys: string[]; continuationKeys: string[]; sessionKey?: string }>();
  const index = (rows: Map<string, NetworkRequest[]>, keys: string[], request: NetworkRequest) => {
    for (const key of keys) {
      const matches = rows.get(key);
      if (matches) matches.push(request);
      else rows.set(key, [request]);
    }
  };
  for (const request of candidates) {
    const calls = responseCalls(request, inspect);
    if (calls.length) {
      operations[request.id] = { ...operations[request.id], timeMs: operations[request.id]?.timeMs ?? null, calls };
    }
    const body = inspect(request.requestMessage).json;
    const responseId = inspect(request.responseMessage).response.id;
    const sourceKeys = calls.map(call => `call:${call.id}`);
    if (typeof responseId === "string") sourceKeys.push(`response:${responseId}`);
    const continuationKeys = resultCallIds(body.input).map(id => `call:${id}`);
    if (typeof body.previous_response_id === "string") continuationKeys.push(`response:${body.previous_response_id}`);
    const session = asRecord(body.client_metadata).session_id;
    const sessionKey = typeof session === "string" ? JSON.stringify([request.url, session]) : undefined;
    if (sessionKey && !sessions.has(sessionKey)) sessions.set(sessionKey, request);
    related.set(request.id, { sourceKeys, continuationKeys, sessionKey });
    index(sources, sourceKeys, request);
    index(continuations, continuationKeys, request);
  }
  // 续接记录可能先于前序响应的最终更新到达，更新任意一端时均重新关联。
  for (const request of [...candidates].reverse()) {
    const keys = related.get(request.id)!.continuationKeys;
    const earlier = new Set(keys.flatMap(key => sources.get(key) ?? []));
    const details = findOperationDetails(request, [...earlier], inspect);
    if (!details) continue;
    const previous = operations[details.sourceRequestId];
    if (previous?.continuationStartedAt !== undefined &&
        previous.continuationStartedAt <= request.startedAt) continue;
    operations[details.sourceRequestId] = { ...details, calls: previous?.calls ?? details.calls };
  }
  for (const request of candidates) {
    const operation = operations[request.id];
    if (!operation) continue;
    if (operation.state === "confirmed" || operation.state === "excluded") continue;
    let state: OperationDetails["state"] = "waiting";
    let reason = "尚未捕获匹配的工具结果；网络响应完成不表示工具执行完成。";
    if (request.truncated || request.metricsUnavailable) {
      state = "unavailable";
      reason = request.truncated ? "捕获报文已截断，无法可靠关联续接。" : "未记录时间指标，无法计算间隔。";
    } else if (request.inFlight) {
      reason = "本行响应仍在接收，等待响应结束和工具结果。";
    } else {
      const { sourceKeys, sessionKey } = related.get(request.id)!;
      const matches = new Set(sourceKeys.flatMap(key => continuations.get(key) ?? []));
      const next = [...matches].filter(item => item.id !== request.id && item.startedAt >= request.startedAt)
        .sort((a, b) => a.startedAt - b.startedAt || b.id - a.id)[0];
      if (next) {
        state = next.truncated || next.metricsUnavailable ? "unavailable" : "unmatched";
        const match = matchContinuation(next, request, inspect);
        reason = typeof match === "string" ? match : "未匹配到可靠的续接记录。";
      } else if (sessionKey) {
        const later = sessions.get(sessionKey);
        if (later && later.id !== request.id && later.startedAt >= request.startedAt) {
          state = "unmatched";
          reason = "已捕获同会话的后续请求，但未发现匹配的工具结果。";
        }
      }
    }
    operations[request.id] = { ...operation, state, reason };
  }
  return operations;
}

function resultCallIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.flatMap(value => {
    const item = asRecord(value);
    return (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
      typeof item.call_id === "string" ? [item.call_id] : [];
  }))];
}

export async function prepareOperationCapture(item: NetworkRequest) {
  const body = inspectMessage(item.requestMessage, false).json;
  const parsed = inspectMessage(item.responseMessage, false);
  const input = Array.isArray(body.input) ? [] as InspectionRecord[] : undefined;
  if (input) {
    const encoder = new TextEncoder();
    for (const value of body.input as unknown[]) {
      const entry = asRecord(value);
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
      input.push({
        role: entry.role, type: entry.type, call_id: entry.call_id,
        fingerprint: String.fromCharCode(...new Uint8Array(digest)),
      });
    }
  }
  const output = responseItems(parsed).flatMap(({ value }) => {
    const call = asRecord(value);
    return call.type === "function_call" || call.type === "custom_tool_call"
      ? [{ type: call.type, call_id: call.call_id, name: call.name, arguments: call.arguments, input: call.input }]
      : [];
  });
  const empty = inspectMessage("", false);
  return {
    request: { ...empty, json: {
      input, previous_response_id: body.previous_response_id,
      client_metadata: { session_id: asRecord(body.client_metadata).session_id },
    } },
    response: { ...empty, response: { id: parsed.response.id, output } },
  };
}

export function correlatePreparedCaptures(
  captures: { item: NetworkRequest; detail: { request: InspectedMessage; response: InspectedMessage } | null }[],
  operations: CaptureState["operations"],
) {
  const messages = new Map<string, InspectedMessage>();
  const empty = inspectMessage("", false);
  const candidates = captures.map(({ item, detail }) => {
    const requestMessage = `request:${item.id}`;
    const responseMessage = `response:${item.id}`;
    if (detail) {
      messages.set(requestMessage, detail.request);
      messages.set(responseMessage, detail.response);
    }
    return { ...item, requestMessage, responseMessage, metricsUnavailable: item.metricsUnavailable || (!detail && !item.inFlight) };
  });
  return correlateCaptures(candidates, operations, message => messages.get(message) ?? empty);
}

export function findOperationDetails(
  current: import("./networkMonitor").NetworkRequest,
  candidates: import("./networkMonitor").NetworkRequest[],
  inspect: MessageInspector = inspectMessage,
): (OperationDetails & { sourceRequestId: number }) | null {
  const earlier = candidates.filter(item => item.id !== current.id && item.startedAt <= current.startedAt)
    .sort((a, b) => b.startedAt - a.startedAt || b.id - a.id);
  for (const previous of earlier) {
    const details = operationDetails(current, previous, inspect);
    if (details) return { ...details, sourceRequestId: previous.id };
  }
  return null;
}

export function operationDetails(
  current: import("./networkMonitor").NetworkRequest,
  previous?: import("./networkMonitor").NetworkRequest,
  inspect: MessageInspector = inspectMessage,
): OperationDetails | null {
  if (!previous) return null;
  const match = matchContinuation(current, previous, inspect);
  return typeof match === "string" ? null : match;
}

function matchContinuation(current: NetworkRequest, previous: NetworkRequest, inspect: MessageInspector): OperationDetails | string {
  if (previous.inFlight) return "前序响应仍在接收。";
  if (previous.metricsUnavailable || current.metricsUnavailable) return "未记录时间指标，无法计算间隔。";
  if (previous.truncated || current.truncated) return "捕获报文已截断，无法可靠关联续接。";
  const before = inspect(previous.requestMessage).json;
  const after = inspect(current.requestMessage).json;
  const response = inspect(previous.responseMessage);
  const sessionBefore = asRecord(before.client_metadata).session_id;
  const sessionAfter = asRecord(after.client_metadata).session_id;
  if (typeof sessionBefore === "string" && typeof sessionAfter === "string" && sessionBefore !== sessionAfter) return "会话标识不同。";
  if (!Array.isArray(after.input)) return "续接请求缺少输入列表。";
  const input = after.input;
  let added: unknown[];
  const hasResponseId = typeof after.previous_response_id === "string";
  if (hasResponseId) {
    if (after.previous_response_id !== response.response.id) return "前序响应 ID 不匹配。";
    added = input;
  } else {
    if (previous.url !== current.url) return "端点不同，且缺少明确的响应 ID 关联。";
    if (sessionBefore !== sessionAfter) return "会话信息不完整，且缺少明确的响应 ID 关联。";
    if (!Array.isArray(before.input) || after.input.length <= before.input.length ||
        !sameInputPrefix(before.input, input)) return "输入历史前缀发生变化，无法确认续接。";
    added = after.input.slice(before.input.length);
  }
  const resultIds = new Set(resultCallIds(added));
  const calls = responseCalls(previous, inspect).filter(call => resultIds.has(call.id));
  if (!calls.length) return "未发现匹配的工具调用 ID。";
  const hasNewUserInput = added.some(item => asRecord(item).role === "user");
  const responseEndedAt = previous.startedAt + previous.timeMs;
  return {
    state: hasNewUserInput ? "excluded" : "confirmed",
    reason: hasNewUserInput ? "已收到工具结果。续接请求包含新的用户输入，本次不计时。" : undefined,
    timeMs: hasNewUserInput ? null : Math.max(0, current.startedAt - responseEndedAt),
    calls,
    continuationRequestId: current.id,
    matchedCallIds: calls.map(call => call.id),
    responseEndedAt,
    continuationStartedAt: current.startedAt,
    matchBasis: hasResponseId ? "response_id" : "input_prefix",
  };
}

export function operationLabel(details: OperationDetails): string {
  if (details.timeMs !== null) return `${details.timeMs}ms`;
  if (details.state === "excluded") return "已匹配未计时";
  if (details.state === "unavailable") return "无法计算";
  if (details.state === "unmatched") return "续接未匹配";
  return "等待工具结果";
}

function responseCalls(request: NetworkRequest, inspect: MessageInspector): OperationDetails["calls"] {
  const seen = new Set<string>();
  return responseItems(inspect(request.responseMessage))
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

export function inspectMessage(message: string, cache = true) {
  if (!cache) return parseMessage(message);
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
