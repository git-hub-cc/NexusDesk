import { asRecord, decodeJson, inspectMessage, operationLabel, responseItems, updateCapture, type OperationDetails } from "./networkInspection";
import type { NetworkRequest } from "./networkMonitor";

type Session = {
  requests: NetworkRequest[];
  input: unknown[];
  calls: Set<string>;
};

const isCall = (type: unknown) => type === "function_call" || type === "custom_tool_call";
const isResult = (type: unknown) => type === "function_call_output" || type === "custom_tool_call_output";

function outputItems(request: NetworkRequest): unknown[] {
  return responseItems(inspectMessage(request.responseMessage)).map(item => {
    if (Object.keys(asRecord(item.value)).length) return item.value;
    return /(?:output_text|refusal)/.test(item.type) ? { role: "assistant", content: item.text } : {};
  });
}

function fingerprint(value: unknown): string {
  const item = asRecord(value);
  if (typeof item.call_id === "string") return `${item.type}:${item.call_id}`;
  if (item.role === "user" || item.role === "assistant") {
    const content = typeof item.content === "string" ? [{ type: "text", text: item.content }]
      : Array.isArray(item.content) ? item.content.map(part => {
        const record = asRecord(part);
        // 响应文本回传为历史时类型和附加字段会变化，按正文匹配同一条消息。
        if (typeof record.text === "string" && ["text", "input_text", "output_text"].includes(String(record.type))) {
          return { type: "text", text: record.text };
        }
        // 附件保留实际内容与身份，不能按导出时的占位文字消重。
        return part;
      }) : item.content;
    return JSON.stringify([item.role, content]);
  }
  return JSON.stringify(value);
}

function fence(text: string, language = "text"): string {
  const length = Math.max(3, ...[...text.matchAll(/`+/g)].map(match => match[0].length + 1));
  const marker = "`".repeat(length);
  return `${marker}${language}\n${text}\n${marker}`;
}

function toolLanguage(name: unknown, text: string): string {
  const tool = String(name ?? "").toLowerCase();
  if (/exec|shell|terminal|powershell/.test(tool) || /\$[a-z_]+\s*=|Get-ChildItem|Write-Output/i.test(text)) return "powershell";
  if (/python/.test(tool)) return "python";
  if (/node|javascript|typescript/.test(tool)) return "javascript";
  return "text";
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(part => {
    const item = asRecord(part);
    if (typeof item.text === "string") return item.text;
    if (typeof item.refusal === "string") return item.refusal;
    if (/image/.test(String(item.type))) return "[图片]";
    if (/file/.test(String(item.type))) return "[文件附件]";
    return "";
  }).filter(Boolean).join("\n\n");
}

function renderItem(value: unknown, names: Map<string, string>): string {
  const item = asRecord(value);
  if (item.role === "system" || item.role === "developer") return "";
  if (item.role === "user") return contentText(item.content);
  if (item.role === "assistant" || item.type === "message") {
    const text = contentText(item.content);
    return text ? `**AI**\n\n${text}` : "";
  }
  if (isCall(item.type)) {
    const raw = item.arguments ?? item.input;
    const decoded = typeof raw === "string" ? decodeJson(raw) : raw;
    const args = asRecord(decoded);
    const command = args.cmd ?? args.command ?? args.code;
    const text = typeof command === "string" ? command
      : typeof decoded === "string" ? decoded : JSON.stringify(decoded, null, 2) ?? "无参数";
    const name = String(item.name ?? "未知工具").replace(/[\r\n*<>]/g, "");
    return `**AI → 程序 · ${name}**\n\n${fence(text, toolLanguage(item.name, text))}`;
  }
  if (isResult(item.type)) {
    const text = typeof item.output === "string" ? item.output
      : Array.isArray(item.output) ? contentText(item.output) : JSON.stringify(item.output, null, 2) ?? "无输出";
    const name = names.get(String(item.call_id)) ?? "工具结果";
    const result = `**程序 → AI · ${name.replace(/[\r\n*<>]/g, "")}**`;
    if (text.length <= 500 && text.split("\n").length <= 10) return `${result}\n\n${fence(text)}`;
    return `${result}\n\n<details>\n<summary>展开执行结果（${text.length} 字符）</summary>\n\n${fence(text)}\n\n</details>`;
  }
  return "";
}

function groupSessions(requests: NetworkRequest[]): Session[] {
  const sessions: Session[] = [];
  const explicit = new Map<string, Session>();
  const responses = new Map<string, Session>();
  for (const request of requests) {
    const body = inspectMessage(request.requestMessage).json;
    const input = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [{ role: "user", content: body.input }] : [];
    const sessionId = asRecord(body.client_metadata).session_id;
    const key = typeof sessionId === "string" ? JSON.stringify([request.url, sessionId]) : undefined;
    let session = key ? explicit.get(key) : undefined;
    const parent = responses.get(String(body.previous_response_id));
    if (!session && parent) {
      const conflict = parent.requests.some(previous => {
        const parentSession = asRecord(inspectMessage(previous.requestMessage).json.client_metadata).session_id;
        return typeof sessionId === "string" && typeof parentSession === "string" && sessionId !== parentSession;
      });
      if (!conflict) session = parent;
    }
    if (!session && !key) {
      const matching = sessions.filter(candidate => candidate.requests[0].url === request.url && (
        input.some(value => isResult(asRecord(value).type) && candidate.calls.has(String(asRecord(value).call_id))) ||
        (candidate.input.some(value => asRecord(value).role === "user") && input.length >= candidate.input.length &&
          candidate.input.every((value, index) => fingerprint(value) === fingerprint(input[index])))
      ));
      if (matching.length === 1) session = matching[0];
    }
    if (!session) {
      session = { requests: [], input: [], calls: new Set() };
      sessions.push(session);
    }
    if (key) explicit.set(key, session);
    session.requests.push(request);
    session.input = input;
    const response = inspectMessage(request.responseMessage);
    if (typeof response.response.id === "string") responses.set(response.response.id, session);
    for (const item of responseItems(response)) {
      const call = asRecord(item.value);
      if (isCall(call.type)) session.calls.add(String(call.call_id));
    }
  }
  return sessions;
}

export function exportCodexMarkdown(
  items: NetworkRequest[],
  operations: Record<number, OperationDetails> = {},
): string {
  const requests = [...items].sort((a, b) => a.startedAt - b.startedAt || b.id - a.id);
  const calculated = requests.reduce((state, request) => updateCapture(state, request),
    { items: [] as NetworkRequest[], operations: {} as Record<number, OperationDetails> }).operations;
  const sessions = groupSessions(requests);
  const lines = ["# Codex 请求记录", "",
    `导出 ${requests.length} 条捕获请求 · ${sessions.length} 个会话`, "",
    "> 范围：当前面板保留的请求快照。按用户请求整理，重复历史仅保留一次；省略系统配置、推理和原始报文。起始上下文可能早于捕获范围，长工具结果可展开查看。", ""];
  sessions.forEach((session, sessionIndex) => {
    lines.push(`## 会话 ${sessionIndex + 1}`, "");
    const seen = new Map<string, number>();
    const names = new Map<string, string>();
    let turn = 0;
    session.requests.forEach((request, requestIndex) => {
      const body = inspectMessage(request.requestMessage).json;
      const input = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [{ role: "user", content: body.input }] : [];
      const output = outputItems(request);
      for (const value of [...input, ...output]) {
        const item = asRecord(value);
        if (isCall(item.type)) names.set(String(item.call_id), String(item.name ?? "未知工具"));
      }
      const counts = new Map<string, number>();
      const incremental = typeof body.previous_response_id === "string" && requestIndex > 0;
      let lastUser = -1;
      input.forEach((value, index) => { if (asRecord(value).role === "user") lastUser = index; });
      input.forEach((value, index) => {
        const key = fingerprint(value);
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const previous = seen.get(key) ?? 0;
        // 完整历史按出现次数消重，保留内容相同但属于新一轮的用户消息。
        if (!incremental && count <= previous) return;
        if (incremental && typeof asRecord(value).call_id === "string" && previous > 0) return;
        seen.set(key, incremental ? previous + 1 : count);
        if (requestIndex === 0 && lastUser >= 0 && index < lastUser) return;
        const item = asRecord(value);
        if (item.role === "user") {
          lines.push(`### 用户请求 ${++turn}${requestIndex === 0 ? "（起始上下文）" : ""}`, "", renderItem(value, names), "");
        } else {
          const text = renderItem(value, names);
          if (text) {
            if (!turn) { lines.push("### 自动续接（用户请求未捕获）", ""); turn++; }
            lines.push(text, "");
          }
        }
      });
      if (!turn) { lines.push("### 自动交互（用户请求未捕获）", ""); turn++; }
      const model = typeof body.model === "string" ? ` · ${body.model.replace(/[\r\n]/g, " ")}` : "";
      const network = request.metricsUnavailable ? "耗时未记录" : `网络 ${request.timeMs} ms`;
      const operation = operations[request.id] ?? calculated[request.id];
      lines.push(`> *交互 ${requestIndex + 1}${model} · ${network}${operation ? ` · 工具续接间隔 ${operationLabel(operation)}` : ""}*`, "");
      let endpoint = request.url.split(/[?#]/)[0];
      // 导出诊断保留端点，不携带地址中的凭据或查询参数。
      endpoint = endpoint.replace(/(https?:\/\/)[^/]*@/i, "$1");
      const diagnostic = {
        requestId: request.id, endpoint,
        startedAt: request.startedAt, networkTimeMs: request.metricsUnavailable ? null : request.timeMs,
        streamState: request.streamState ?? null,
        sessionId: asRecord(body.client_metadata).session_id ?? null,
        responseId: inspectMessage(request.responseMessage).response.id ?? null,
        previousResponseId: body.previous_response_id ?? null,
        callIds: output.map(asRecord).filter(value => isCall(value.type)).map(value => value.call_id),
        resultCallIds: input.map(asRecord).filter(value => isResult(value.type)).map(value => value.call_id),
        truncated: Boolean(request.truncated), inFlight: Boolean(request.inFlight),
        metricsUnavailable: Boolean(request.metricsUnavailable),
        operationState: operation?.state ?? null, operationReason: operation?.reason ?? null,
        continuationRequestId: operation?.continuationRequestId ?? null,
        matchedCallIds: operation?.matchedCallIds ?? [],
        responseEndedAt: operation?.responseEndedAt ?? null,
        continuationStartedAt: operation?.continuationStartedAt ?? null,
        matchBasis: operation?.matchBasis ?? null,
      };
      lines.push("> 关联诊断：", "", "```json",
        ...JSON.stringify(diagnostic, null, 2).split("\n"), "```", "");
      for (const value of output) {
        const key = fingerprint(value);
        seen.set(key, (seen.get(key) ?? 0) + 1);
        const text = renderItem(value, names);
        if (text) lines.push(text, "");
      }
      const notices = [
        request.inFlight ? "响应接收中，内容尚未完整" : "",
        request.truncated ? "捕获报文已截断" : "",
        request.failed || (request.status !== null && request.status >= 400) ? `请求失败（HTTP ${request.status ?? "未知"}）` : "",
        request.streamState === "closed" ? "客户端关闭响应" : "",
        request.streamState === "unconfirmed" ? "响应完成未确认" : "",
      ].filter(Boolean);
      if (notices.length) lines.push(`> ${notices.join("；")}`, "");
    });
  });
  return lines.join("\n").trimEnd() + "\n";
}
