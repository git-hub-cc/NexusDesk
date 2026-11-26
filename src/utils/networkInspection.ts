export type InspectionRecord = Record<string, unknown>;
export const asRecord = (value: unknown): InspectionRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as InspectionRecord)
    : {};

export function operationTimeMs(
  current: import("./networkMonitor").NetworkRequest,
  previous?: import("./networkMonitor").NetworkRequest,
): number | null {
  return operationDetails(current, previous)?.timeMs ?? null;
}

export type OperationDetails = {
  timeMs: number;
  calls: { id: string; name: string; command: string; copyText?: string }[];
};

export function extractShellCommands(source: string): string[] {
  // 只静态读取工具调用中的字符串字面量，绝不执行捕获的 JavaScript。
  const tokens = [...source.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|\s+|[\s\S]/g)]
    .map(match => match[0])
    .filter(token => !/^\s+$/.test(token) && !token.startsWith("//") && !token.startsWith("/*"));
  const literal = (token: string | undefined): string | null => {
    if (!token || !/^["'`]/.test(token) || (token[0] === "`" && token.includes("${"))) return null;
    return token.slice(1, -1).replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g, (escape, point, unicode, hex) => {
      if (point || unicode || hex) {
        const code = parseInt(point || unicode || hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
      }
      const value = escape.slice(1);
      if (/^[\r\n]/.test(value)) return "";
      return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" } as Record<string, string>)[value] ?? value;
    });
  };
  const commands: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "tools" || tokens[i + 1] !== "." ||
        !["exec_command", "shell_command"].includes(tokens[i + 2]) ||
        tokens[i + 3] !== "(" || tokens[i + 4] !== "{") continue;
    let depth = 1;
    let command: string | null = null;
    for (let j = i + 5; j < tokens.length && depth; j++) {
      const token = tokens[j];
      if (depth === 1 && (tokens[j - 1] === "{" || tokens[j - 1] === ",") &&
          ["cmd", "command"].includes(literal(token) ?? token) && tokens[j + 1] === ":") {
        command = [",", "}"].includes(tokens[j + 3]) ? literal(tokens[j + 2]) : null;
      }
      if (["{", "[", "("].includes(token)) depth++;
      if (["}", "]", ")"].includes(token)) depth--;
      // 动态对象展开可能覆盖命令，无法静态确认时保留原始工具代码。
      if (depth === 1 && token === "." && tokens[j + 1] === "." && tokens[j + 2] === ".") command = null;
      if (depth === 0 && command !== null) commands.push(command);
    }
  }
  return commands;
}

export function findOperationDetails(
  current: import("./networkMonitor").NetworkRequest,
  candidates: import("./networkMonitor").NetworkRequest[],
): OperationDetails | null {
  const earlier = candidates.filter(item => item.id !== current.id && item.startedAt <= current.startedAt)
    .sort((a, b) => b.startedAt - a.startedAt || b.id - a.id);
  for (const previous of earlier) {
    const details = operationDetails(current, previous);
    if (details) return details;
  }
  return null;
}

export function operationDetails(
  current: import("./networkMonitor").NetworkRequest,
  previous?: import("./networkMonitor").NetworkRequest,
): OperationDetails | null {
  if (!previous || previous.inFlight || previous.metricsUnavailable || current.metricsUnavailable ||
      previous.truncated || current.truncated || previous.url !== current.url) return null;
  const before = inspectMessage(previous.requestMessage).json;
  const after = inspectMessage(current.requestMessage).json;
  const response = inspectMessage(previous.responseMessage);
  const sessionBefore = asRecord(before.client_metadata).session_id;
  const sessionAfter = asRecord(after.client_metadata).session_id;
  if (sessionBefore !== sessionAfter) return null;
  if (!Array.isArray(after.input)) return null;
  const input = after.input;
  let added: unknown[];
  if (typeof after.previous_response_id === "string" && after.previous_response_id !== response.response.id) return null;
  if (typeof after.previous_response_id === "string" && after.previous_response_id === response.response.id) {
    added = after.input;
  } else {
    if (!Array.isArray(before.input) || after.input.length <= before.input.length ||
        !before.input.every((item, index) => JSON.stringify(item) === JSON.stringify(input[index]))) return null;
    added = after.input.slice(before.input.length);
  }
  // 仅统计工具调用的续接请求，避免把用户输入间隔或无法确认的请求计为操作耗时。
  if (added.some(item => asRecord(item).role === "user")) return null;
  const calls = responseItems(response)
    .map(item => asRecord(item.value))
    .filter(item => item.type === "function_call" || item.type === "custom_tool_call")
    .filter(item => typeof item.call_id === "string");
  const results = new Set(added.flatMap(item => {
    const record = asRecord(item);
    return (record.type === "function_call_output" || record.type === "custom_tool_call_output") && typeof record.call_id === "string" ? [record.call_id] : [];
  }));
  const seen = new Set<string>();
  const matched = calls.filter(call => {
    const id = call.call_id as string;
    if (!results.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map(call => {
    const raw = call.arguments ?? call.input;
    const decoded = typeof raw === "string" ? decodeJson(raw) : raw;
    const args = asRecord(decoded);
    const command = args.cmd ?? args.command;
    const name = typeof call.name === "string" ? call.name : "未知工具";
    const script = typeof decoded === "string" ? decoded : typeof args.code === "string" ? args.code : null;
    const commands = /(?:^|\.)exec$/.test(name) && script !== null ? extractShellCommands(script) : [];
    return {
      id: call.call_id as string,
      name,
      command: script ?? (typeof command === "string" ? command
        : typeof decoded === "string" ? decoded : JSON.stringify(decoded, null, 2) ?? "无参数"),
      copyText: commands.length ? commands.join("\n") : undefined,
    };
  });
  return matched.length ? {
    timeMs: Math.max(0, current.startedAt - previous.startedAt - previous.timeMs),
    calls: matched,
  } : null;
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
export function inspectMessage(message: string) {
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
  // Group deltas by output item and content part so concurrent outputs remain distinct.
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
