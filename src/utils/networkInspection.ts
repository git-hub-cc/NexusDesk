export type InspectionRecord = Record<string, unknown>;
export const asRecord = (value: unknown): InspectionRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as InspectionRecord)
    : {};

export type OperationDetails = {
  timeMs: number;
  calls: { id: string; name: string; command: string; copyText?: string; copyError?: string }[];
};

function scriptTokens(source: string): string[] {
  // 只静态读取工具调用中的字符串字面量，绝不执行捕获的 JavaScript。
  return [...source.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|\s+|[\s\S]/g)]
    .map(match => match[0])
    .filter(token => !/^\s+$/.test(token) && !token.startsWith("//") && !token.startsWith("/*"));
}

function literal(token: string | undefined): string | null {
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
}

export function extractShellCommands(source: string): string[] {
  const tokens = scriptTokens(source);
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

const psQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

function patchCommand(patch: string): string | undefined {
  patch = patch.replace(/\r\n/g, "\n");
  if (!patch.startsWith("*** Begin Patch\n") || !patch.trimEnd().endsWith("*** End Patch")) return undefined;
  // 将补丁作为数据传入独立 Node 进程，不依赖 Codex 的内部工具。
  const program = `
const fs = require('node:fs');
const path = require('node:path');
const lines = ${JSON.stringify(patch)}.replace(/\\r\\n/g, '\\n').trimEnd().split('\\n');
const changes = [];
let i = 1;
while (i < lines.length - 1) {
  const header = /^\\*\\*\\* (Add|Delete|Update) File: (.+)$/.exec(lines[i++]);
  if (!header) throw Error('无效的补丁文件头');
  const [, kind, file] = header;
  if (kind === 'Delete') { changes.push({file, remove: true}); continue; }
  if (kind === 'Add') {
    const added = [];
    while (i < lines.length && lines[i].startsWith('+')) added.push(lines[i++].slice(1));
    if (fs.existsSync(file)) throw Error('文件已存在: ' + file);
    changes.push({file, content: added.join('\\n') + '\\n'});
    continue;
  }
  let destination = file;
  if (lines[i]?.startsWith('*** Move to: ')) destination = lines[i++].slice(13);
  const original = fs.readFileSync(file, 'utf8');
  const newline = original.includes('\\r\\n') ? '\\r\\n' : '\\n';
  const source = original.replace(/\\r\\n/g, '\\n').split('\\n');
  if (source.at(-1) === '') source.pop();
  let cursor = 0;
  while (i < lines.length && !lines[i].startsWith('*** ')) {
    const marker = lines[i++];
    if (marker !== '@@' && !marker.startsWith('@@ ')) throw Error('无效的补丁区块');
    if (marker.startsWith('@@ ')) {
      const anchor = source.indexOf(marker.slice(3), cursor);
      if (anchor < 0) throw Error('找不到补丁锚点: ' + marker);
      cursor = anchor + 1;
    }
    const before = [], after = [];
    while (i < lines.length && !lines[i].startsWith('@@') && !lines[i].startsWith('*** ')) {
      const line = lines[i++];
      if (![' ', '+', '-'].includes(line[0])) throw Error('无效的补丁行');
      if (line[0] !== '+') before.push(line.slice(1));
      if (line[0] !== '-') after.push(line.slice(1));
    }
    const eof = lines[i] === '*** End of File';
    if (eof) i++;
    let position = -1;
    for (let n = cursor; n <= source.length - before.length; n++) {
      if (eof && n + before.length !== source.length) continue;
      if (before.every((line, offset) => source[n + offset] === line)) { position = n; break; }
    }
    if (position < 0) throw Error('补丁上下文不匹配: ' + file);
    source.splice(position, before.length, ...after);
    cursor = position + after.length;
  }
  changes.push({file: destination, content: source.join(newline) + newline});
  if (destination !== file) changes.push({file, remove: true});
}
for (const change of changes) {
  if (change.remove) fs.unlinkSync(change.file);
  else { fs.mkdirSync(path.dirname(change.file), {recursive: true}); fs.writeFileSync(change.file, change.content, 'utf8'); }
}
console.log('补丁已应用');
`;
  const encoded = btoa(Array.from(new TextEncoder().encode(program), byte => String.fromCharCode(byte)).join(""));
  return `& node -e ${psQuote(`eval(Buffer.from('${encoded}', 'base64').toString('utf8'))`)}\nif ($LASTEXITCODE -ne 0) { throw '补丁应用失败' }`;
}

function shellCommand(args: InspectionRecord): string | undefined {
  const command = args.cmd ?? args.command;
  if (typeof command !== "string") return undefined;
  const shell = typeof args.shell === "string" ? args.shell : "";
  let result = command;
  if (shell && !/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shell)) {
    result = `& ${psQuote(shell)} -c ${psQuote(command)}`;
  }
  return typeof args.workdir === "string"
    ? `Push-Location -LiteralPath ${psQuote(args.workdir)}\ntry {\n${result}\n} finally { Pop-Location }`
    : result;
}

export function powershellCommand(name: string, input: unknown): string | undefined {
  const tool = name.split(".").at(-1);
  if (tool === "apply_patch") return typeof input === "string" ? patchCommand(input) : undefined;
  if (tool === "exec_command" || tool === "shell_command") return shellCommand(asRecord(input));
  if (tool !== "exec") return undefined;
  const source = typeof input === "string" ? input : asRecord(input).code;
  if (typeof source !== "string") return undefined;
  const tokens = scriptTokens(source);
  if (tokens.some((token, index) => ["if", "for", "while", "switch", "function", "throw", "try", "catch"].includes(token)
    || (token === "=" && tokens[index + 1] === ">"))) return undefined;
  const commands: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "tools" || tokens[i + 1] !== "." || tokens[i + 3] !== "(") continue;
    const nested = tokens[i + 2];
    let command: string | undefined;
    if (nested === "apply_patch" && tokens[i + 5] === ")") {
      const patch = literal(tokens[i + 4]);
      command = patch === null ? undefined : patchCommand(patch);
    } else if (["exec_command", "shell_command"].includes(nested) && tokens[i + 4] === "{") {
      const args: InspectionRecord = {};
      let j = i + 5;
      for (; tokens[j] !== "}" && j < tokens.length;) {
        const key = literal(tokens[j]) ?? tokens[j];
        if (tokens[j + 1] !== ":" || ![",", "}"].includes(tokens[j + 3])) return undefined;
        if (["cmd", "command", "workdir", "shell"].includes(key) && literal(tokens[j + 2]) === null) return undefined;
        args[key] = literal(tokens[j + 2]) ?? tokens[j + 2];
        j += 3;
        if (tokens[j] === ",") j++;
      }
      command = shellCommand(args);
    }
    if (command === undefined) return undefined;
    commands.push(command);
  }
  return commands.length ? commands.join("\n") : undefined;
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
    const copyText = powershellCommand(name, decoded);
    return {
      id: call.call_id as string,
      name,
      command: script ?? (typeof command === "string" ? command
        : typeof decoded === "string" ? decoded : JSON.stringify(decoded, null, 2) ?? "无参数"),
      copyText,
      copyError: copyText === undefined ? "此工具依赖 Codex 运行环境或包含动态参数，无法转换为 PowerShell 命令" : undefined,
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
