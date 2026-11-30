import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";

const inspection = { exports: {} };
function load(path, context) {
  const source = fs.readFileSync(new URL(path, import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports;
}
load("../src/utils/networkInspection.ts", inspection);
const { exportCodexMarkdown } = load("../src/utils/codexExport.ts", {
  exports: {}, require: () => inspection.exports,
});
const user = text => ({ role: "user", content: [{ type: "input_text", text }] });
const assistant = text => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const call = (id, command = "npm run build") => ({ type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd: command }) });
const result = (id, output = "build passed") => ({ type: "function_call_output", call_id: id, output });
const request = (id, input, output = [], extra = {}) => ({
  id, url: "/responses", startedAt: id * 1000, timeMs: 200, status: 200,
  requestMessage: JSON.stringify({ client_metadata: { session_id: "a" }, model: "codex", input }),
  responseMessage: JSON.stringify({ id: `r${id}`, output }), ...extra,
});
const occurrences = (text, fragment) => text.split(fragment).length - 1;

test("automatic interactions render indented while user requests stay at the outer level", () => {
  const prompt = user("检查项目");
  const tool = call("c1", "Write-Output 'first'\nWrite-Output 'second'");
  const first = request(1, [prompt], [assistant("执行检查\n\n- 检查一\n- 检查二"), tool]);
  const next = request(2, [prompt, tool, result("c1", "完整结果\n".repeat(30))], [assistant("检查完成")], { truncated: true });
  const final = request(3, [...JSON.parse(next.requestMessage).input, assistant("检查完成"), user("下一项")], [assistant("开始下一项")]);
  const markdown = exportCodexMarkdown([first, next, final]);
  const tree = unified().use(remarkParse).parse(markdown);
  const quotes = tree.children.filter(node => node.type === "blockquote");
  function descendants(node) {
    return [node, ...(node.children ?? []).flatMap(descendants)];
  }
  assert.equal(tree.children.filter(node => node.type === "heading" && node.depth === 3).length, 2);
  assert.ok(tree.children.some(node => node.type === "paragraph" && node.children.some(child => child.value === "检查项目")));
  assert.ok(tree.children.some(node => node.type === "paragraph" && node.children.some(child => child.value === "下一项")));
  assert.equal(tree.children.some(node => node.type === "code" || node.type === "list"), false);
  const indented = quotes.flatMap(descendants);
  assert.ok(indented.some(node => node.type === "list"));
  assert.ok(indented.some(node => node.type === "code" && node.value === "Write-Output 'first'\nWrite-Output 'second'"));
  assert.ok(indented.some(node => node.type === "code" && node.value === "完整结果\n".repeat(30)));
  assert.ok(indented.some(node => node.type === "html" && node.value.includes("<details>")));
  for (const line of markdown.split("\n")) {
    if (/AI|程序 →|交互 \d|捕获报文已截断/.test(line)) assert.ok(line.startsWith("> "), line);
  }
});

const historyAssistant = text => ({ role: "assistant", content: [{ type: "input_text", text }] });
const annotatedAssistant = text => ({ ...assistant(text), id: "message-id", status: "completed",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
});

test("responses replayed as input text or plain strings are not exported again", () => {
  const first = request(1, [user("hi")], [annotatedAssistant("你好")]);
  const second = request(2, [user("hi"), historyAssistant("你好"), user("统计文件")], [
    annotatedAssistant("开始统计"), call("c1"),
  ]);
  const third = request(3, [user("hi"), { role: "assistant", content: "你好" }, user("统计文件"),
    historyAssistant("开始统计"), call("c1"), result("c1", "2941"),
  ], [annotatedAssistant("共 2941 个文件")]);
  const fourth = request(4, [...JSON.parse(third.requestMessage).input,
    historyAssistant("共 2941 个文件"), user("你擅长什么"),
  ], [assistant("编写代码")]);
  const markdown = exportCodexMarkdown([first, second, third, fourth]);
  for (const text of ["你好", "开始统计", "共 2941 个文件", "npm run build"]) {
    assert.equal(occurrences(markdown, text), 1, text);
  }
  assert.equal(occurrences(markdown, "### 用户请求"), 3);
  assert.ok(markdown.indexOf("你好") < markdown.indexOf("### 用户请求 2"));
  assert.ok(markdown.indexOf("开始统计") < markdown.indexOf("程序 → AI"));
  assert.ok(markdown.indexOf("共 2941 个文件") < markdown.indexOf("### 用户请求 3"));
});

test("normalization preserves identical replies that occur in separate turns", () => {
  const first = request(1, [user("继续")], [annotatedAssistant("完成")]);
  const second = request(2, [user("继续"), historyAssistant("完成"), user("继续")], [annotatedAssistant("完成")]);
  const third = request(3, [user("继续"), historyAssistant("完成"), user("继续"),
    { role: "assistant", content: "完成" }, user("继续"),
  ], [annotatedAssistant("完成")]);
  const markdown = exportCodexMarkdown([first, second, third]);
  assert.equal(occurrences(markdown, "完成"), 3);
  assert.equal(occurrences(markdown, "继续"), 3);
});

test("normalization keeps attachment identities and content order distinct", () => {
  const image = url => ({ type: "input_image", image_url: url });
  const file = id => ({ type: "input_file", file_id: id });
  const messages = [
    { role: "user", content: [image("image-a"), file("file-a")] },
    { role: "user", content: [image("image-b"), file("file-a")] },
    { role: "user", content: [image("image-b"), file("file-b")] },
    { role: "user", content: [file("file-b"), image("image-b")] },
  ];
  const requests = messages.map((_, index) => request(index + 1, messages.slice(0, index + 1)));
  const markdown = exportCodexMarkdown(requests);
  assert.equal(occurrences(markdown, "### 用户请求"), 4);
});

test("export removes cumulative input and SSE duplicates while preserving interaction order", () => {
  const prompt = user("修复构建");
  const tool = call("c1");
  const report = result("c1");
  const first = request(1, [prompt], [assistant("我先检查"), tool]);
  const second = request(2, [prompt, assistant("我先检查"), tool, report], [assistant("已修复")]);
  const third = request(3, [prompt, assistant("我先检查"), tool, report, assistant("已修复"), user("增加测试")], [assistant("测试通过")]);
  const markdown = exportCodexMarkdown([third, first, second], { 1: { timeMs: 800, calls: [] } });
  for (const text of ["修复构建", "我先检查", "npm run build", "build passed", "已修复", "增加测试"]) {
    assert.equal(occurrences(markdown, text), 1, text);
  }
  assert.ok(markdown.indexOf("修复构建") < markdown.indexOf("我先检查"));
  assert.ok(markdown.indexOf("npm run build") < markdown.indexOf("build passed"));
  assert.ok(markdown.indexOf("build passed") < markdown.indexOf("已修复"));
  assert.match(markdown, /用户请求 2/);
  assert.match(markdown, /工具续接间隔 800ms/);
});

test("incremental response chains work without session metadata and repeat user text is retained", () => {
  const first = request(1, [user("继续")], [call("c1")]);
  first.requestMessage = JSON.stringify({ input: [user("继续")] });
  const next = request(2, [], [assistant("完成")], {
    requestMessage: JSON.stringify({ previous_response_id: "r1", input: [result("c1")] }),
  });
  const third = request(3, [], [assistant("再次完成")], {
    requestMessage: JSON.stringify({ previous_response_id: "r2", input: [user("继续")] }),
  });
  const markdown = exportCodexMarkdown([next, first, third]);
  assert.match(markdown, /1 个会话/);
  assert.equal(occurrences(markdown, "继续"), 2);
  assert.match(markdown, /用户请求 2/);
  assert.equal(occurrences(markdown, "npm run build"), 1);
});

test("full history preserves identical messages in distinct user turns", () => {
  const one = request(1, [user("继续")], [assistant("完成")]);
  const two = request(2, [user("继续"), assistant("完成"), user("继续")], [assistant("完成")]);
  const three = request(3, [user("继续"), assistant("完成"), user("继续"), assistant("完成"), user("继续")]);
  const markdown = exportCodexMarkdown([one, two, three]);
  assert.equal(occurrences(markdown, "继续"), 3);
  assert.equal(occurrences(markdown, "完成"), 2);
  assert.match(markdown, /用户请求 3/);
});

test("sessions stay separate even when their prompts and call IDs match", () => {
  const first = request(1, [user("同一问题")], [call("shared")]);
  const other = request(2, [], [call("shared")], {
    requestMessage: JSON.stringify({ client_metadata: { session_id: "b" }, input: [user("同一问题")] }),
  });
  const markdown = exportCodexMarkdown([other, first]);
  assert.match(markdown, /2 个会话/);
  assert.equal(occurrences(markdown, "同一问题"), 2);
  assert.equal(occurrences(markdown, "npm run build"), 2);
});

test("starting context excludes historical turns, instructions, reasoning and binary image data", () => {
  const first = request(1, [
    { type: "message", role: "developer", content: "PRIVATE_CONFIG" }, user("历史问题"), assistant("历史回答"),
    { role: "user", content: [{ type: "input_text", text: "当前问题" }, { type: "input_image", image_url: "data:image/png;base64,SECRET_IMAGE" }] },
  ], [{ type: "reasoning", encrypted_content: "SECRET_REASONING" }, assistant("当前回答")]);
  const markdown = exportCodexMarkdown([first]);
  assert.match(markdown, /当前问题/);
  assert.match(markdown, /\[图片\]/);
  assert.doesNotMatch(markdown, /历史问题|历史回答|PRIVATE_CONFIG|SECRET_IMAGE|SECRET_REASONING/);
  assert.match(markdown, /起始上下文/);
  const next = request(2, [
    ...JSON.parse(first.requestMessage).input,
    { type: "message", role: "system", content: [{ type: "input_text", text: "NEW_SYSTEM_CONFIG" }] },
  ], [assistant("后续回答")]);
  assert.doesNotMatch(exportCodexMarkdown([first, next]), /NEW_SYSTEM_CONFIG/);
});

test("custom tools preserve commands, use safe fences and collapse long results", () => {
  const tool = { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: "*** Begin Patch\n```\n*** End Patch" };
  const first = request(1, [user("修改")], [tool]);
  const next = request(2, [user("修改"), tool, { type: "custom_tool_call_output", call_id: "c1", output: "x".repeat(900) }]);
  const markdown = exportCodexMarkdown([first, next]);
  assert.match(markdown, /> ````text\n> \*\*\* Begin Patch/);
  assert.match(markdown, /<summary>展开执行结果（900 字符）<\/summary>/);
  assert.match(markdown, new RegExp("x".repeat(900)));
});

test("partial and failed captures stay explicit and streaming text is exported once", () => {
  const first = request(1, [], [], {
    inFlight: true, truncated: true,
    responseMessage: '200 OK\r\ncontent-type: text/event-stream\r\n\r\nevent: response.output_text.delta\ndata: {"delta":"正在回答","item_id":"m1"}\n\n',
  });
  const failed = request(2, [], [], { failed: true, status: 502 });
  const markdown = exportCodexMarkdown([first, failed]);
  assert.match(markdown, /用户请求未捕获/);
  assert.match(markdown, /正在回答/);
  assert.match(markdown, /响应接收中/);
  assert.match(markdown, /捕获报文已截断/);
  assert.match(markdown, /请求失败（HTTP 502）/);
});

test("export includes safe endpoint and continuation diagnostics for unmatched requests", () => {
  const source = request(1, [user('检查')], [call('c1')], {
    url: 'https://name:secret@example.com/responses?key=private', truncated: true,
  });
  const markdown = exportCodexMarkdown([source]);
  assert.match(markdown, /工具续接间隔 无法计算/);
  assert.match(markdown, /"endpoint": "https:\/\/example.com\/responses"/);
  assert.match(markdown, /"sessionId": "a"/);
  assert.match(markdown, /"responseId": "r1"/);
  assert.match(markdown, /"callIds":/);
  assert.match(markdown, /> 关联诊断：\n\n```json\n\{\n  "requestId"/);
  assert.doesNotMatch(markdown, /> ```json|>   "requestId"/);
  assert.match(markdown, /捕获报文已截断，无法可靠关联续接/);
  assert.doesNotMatch(markdown, /secret|private/);
});
test("export keeps explicit response chains together across endpoint changes", () => {
  const first = request(1, [user('继续')], [call('c1')]);
  const next = request(2, [], [assistant('完成')], {
    url: 'https://other.example/responses',
    requestMessage: JSON.stringify({ client_metadata: { session_id: 'a' }, previous_response_id: 'r1', input: [result('c1')] }),
  });
  assert.match(exportCodexMarkdown([first, next]), /1 个会话/);
  next.requestMessage = next.requestMessage.replace('"session_id":"a"', '"session_id":"b"');
  assert.match(exportCodexMarkdown([first, next]), /2 个会话/);
});
