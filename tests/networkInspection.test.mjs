import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

const source = fs.readFileSync(
  new URL("../src/features/network/utils/networkInspection.ts", import.meta.url),
  "utf8",
);
const context = vm.createContext({ exports: {}, crypto: webcrypto, TextEncoder });
vm.runInContext(
  ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText,
  context,
);
const { inspectMessage, readableItems, responseItems } = context.exports;
const { operationDetails } = context.exports;
const { findOperationDetails } = context.exports;
const { updateCapture } = context.exports;
const { operationLabel } = context.exports;
const { prepareOperationCapture, correlatePreparedCaptures } = context.exports;

const captureRequest = (id, session = "a") => ({
  id, url: "/responses", startedAt: id * 1000, timeMs: 200,
  requestMessage: JSON.stringify({ client_metadata: { session_id: session }, input: [] }),
  responseMessage: JSON.stringify({ id: `resp-${id}`, output: [{
    type: "function_call", call_id: `call-${id}`, name: "exec_command",
    arguments: JSON.stringify({ cmd: `command-${id}` }),
  }] }),
});
const continuation = (id, parentId, session = "a") => ({
  ...captureRequest(id, session),
  requestMessage: JSON.stringify({ client_metadata: { session_id: session },
    previous_response_id: `resp-${parentId}`,
    input: [{ type: "function_call_output", call_id: `call-${parentId}`, output: "ok" }],
  }),
});

test("capture shows response commands immediately and fills time on the source row across sessions", () => {
  const initial = { items: [], operations: {} };
  const pending = updateCapture(initial, captureRequest(1));
  assert.equal(pending.operations[1].timeMs, null);
  assert.equal(pending.operations[1].calls[0].command, "command-1");
  const interleaved = updateCapture(pending, captureRequest(2, "b"));
  const confirmed = updateCapture(interleaved, continuation(3, 1));
  assert.equal(confirmed.operations[1].timeMs, 1800);
  assert.equal(confirmed.operations[2].timeMs, null);
  assert.equal(confirmed.operations[3].timeMs, null);
  assert.equal(confirmed.operations[3].calls[0].command, "command-3");
  assert.equal(pending.operations[1].timeMs, null);
  assert.equal(Object.keys(initial.operations).length, 0);
  const repeated = updateCapture(confirmed, continuation(4, 1));
  assert.equal(repeated.operations[1].timeMs, 1800);
});

test("capture backfills when the source response finishes after the continuation arrives", () => {
  let state = updateCapture({ items: [], operations: {} }, { ...captureRequest(1), inFlight: true });
  state = updateCapture(state, continuation(2, 1));
  assert.equal(state.operations[1].timeMs, null);
  state = updateCapture(state, { ...captureRequest(1), inFlight: false });
  assert.equal(state.operations[1].timeMs, 800);
  assert.equal(state.operations[2].timeMs, null);
});

test("prepared captures associate an older response with a continuation beyond 12 rows", async () => {
  const user = { role: "user", content: "执行" };
  const source = { ...captureRequest(1), requestMessage: JSON.stringify({
    client_metadata: { session_id: "a" }, input: [user],
  }) };
  const next = { ...continuation(13, 1), requestMessage: JSON.stringify({
    client_metadata: { session_id: "a" }, input: [
      user, { type: "function_call_output", call_id: "call-1", output: "ok" },
    ],
  }) };
  const prepare = async item => ({
    item: { ...item, archived: !item.inFlight, requestMessage: "", responseMessage: "" },
    detail: await prepareOperationCapture(item),
  });
  const captures = await Promise.all([
    next, ...Array.from({ length: 11 }, (_, index) => captureRequest(12 - index, "b")),
    { ...source, inFlight: true },
  ].map(prepare));
  const waiting = correlatePreparedCaptures(captures, {});
  assert.equal(waiting[1].state, "waiting");
  captures[12] = await prepare(source);
  const confirmed = correlatePreparedCaptures(captures, waiting);
  assert.equal(confirmed[1].state, "confirmed");
  assert.equal(confirmed[1].timeMs, 11800);
  assert.equal(confirmed[1].continuationRequestId, 13);
  assert.match(confirmed[1].matchBasis, /input_prefix/);
});

test("capture preserves confirmed time after continuation eviction and prunes removed source summaries", () => {
  // 同一批记录的到达顺序可能与开始时间不同。
  const source = { ...captureRequest(1), startedAt: 1000, timeMs: 0 };
  const next = { ...continuation(2, 1), startedAt: 1000 };
  let state = updateCapture({ items: [], operations: {} }, source);
  state = updateCapture(state, next);
  assert.equal(state.operations[1].timeMs, 0);
  for (let id = 3; id <= 13; id++) state = updateCapture(state, captureRequest(id, "b"));
  assert.equal(state.items.length, 12);
  assert.equal(state.items.some(item => item.id === 2), false);
  assert.equal(state.operations[1].timeMs, 0);
  assert.equal(state.operations[2], undefined);
  state = updateCapture(state, { ...source });
  assert.equal(state.operations[1].timeMs, 0);
  state = updateCapture(state, captureRequest(14, "b"));
  assert.equal(state.operations[1], undefined);
  assert.equal(Object.keys(state.operations).length, 12);
});

test("capture matches tool output bundled with a new user turn without timing it", async () => {
  const source = captureRequest(1);
  const next = continuation(2, 1);
  const body = JSON.parse(next.requestMessage);
  const newUser = { role: "user", content: "下一轮" };
  const mixed = { ...next, requestMessage: JSON.stringify({ ...body, input: [...body.input, newUser] }) };
  const later = continuation(3, 1);
  const captures = await Promise.all([later, mixed, source].map(async item => ({
    item, detail: await prepareOperationCapture(item),
  })));
  const operations = correlatePreparedCaptures(captures, {});
  const matched = operations[1];
  assert.equal(matched.state, "excluded");
  assert.equal(matched.timeMs, null);
  assert.equal(matched.continuationRequestId, 2);
  assert.equal(matched.matchedCallIds.join(","), "call-1");
  assert.equal(operationLabel(matched), "已匹配未计时");
  assert.match(matched.reason, /包含新的用户输入/);
  assert.equal(correlatePreparedCaptures([captures[0], captures[2]], operations)[1].timeMs, null);

  const pending = updateCapture({ items: [], operations: {} }, source);
  const unrelated = { ...next, requestMessage: JSON.stringify({ ...body, input: [newUser] }) };
  const unmatched = updateCapture(pending, unrelated).operations[1];
  assert.equal(unmatched.state, "unmatched");
  assert.match(unmatched.reason, /未发现匹配的工具调用 ID/);
});
test("image input parsing and prefix comparison are reused across stream updates", () => {
  const image = { role: "user", content: [{ type: "input_image", image_url: 'A'.repeat(1024 * 1024) }] };
  const previous = { url: '/responses', startedAt: 100, timeMs: 10,
    requestMessage: JSON.stringify({ input: [image] }),
    responseMessage: JSON.stringify({ output: [{ type: 'function_call', call_id: 'call', name: 'exec' }] }) };
  const current = { url: '/responses', startedAt: 200,
    requestMessage: JSON.stringify({ input: [image, { type: 'function_call_output', call_id: 'call', output: 'ok' }] }) };
  assert.strictEqual(inspectMessage(current.requestMessage), inspectMessage(current.requestMessage));
  let serialized = 0;
  context.stringifyCounter = () => { serialized++; };
  vm.runInContext('const originalStringify = JSON.stringify; JSON.stringify = (...args) => { if (args[0]?.role === "user") stringifyCounter(); return originalStringify(...args); };', context);
  try {
    assert.equal(operationDetails(current, previous).calls.length, 1);
    const first = serialized;
    assert.ok(first >= 2);
    for (let i = 0; i < 10; i++) operationDetails({ ...current, timeMs: i }, previous);
    assert.equal(serialized, first);
    const changed = { ...current, requestMessage: current.requestMessage.replace('AAAA', 'BAAA') };
    assert.equal(operationDetails(changed, previous), null);
  } finally {
    vm.runInContext('JSON.stringify = originalStringify;', context);
  }
});
test("operation summary preserves original dispatcher commands", () => {
  const previous = {
    id: 1, url: "/responses", startedAt: 1000, timeMs: 200,
    requestMessage: JSON.stringify({ input: [] }),
    responseMessage: JSON.stringify({ id: "wrapped", output: [{
      type: "custom_tool_call", call_id: "wrapper", name: "functions.exec",
      input: 'text(await tools.exec_command({cmd:"npm run build"})); text(await tools.exec_command({cmd:"git status"}));',
    }] }),
  };
  const current = { id: 2, url: "/responses", startedAt: 2000,
    requestMessage: JSON.stringify({ previous_response_id: "wrapped", input: [
      { type: "custom_tool_call_output", call_id: "wrapper", output: "done" },
    ] }),
  };
  const details = findOperationDetails(current, [previous]);
  assert.equal(details.calls.length, 1);
  assert.equal(details.calls[0].command, JSON.parse(previous.responseMessage).output[0].input);
  assert.equal(details.calls[0].name, "functions.exec");
});

test("operation summary matches calls across interleaved sessions and excludes historical tools", () => {
  const user = { role: "user", content: "执行" };
  const calls = [
    { type: "function_call", call_id: "shell", name: "exec_command", arguments: '{"cmd":"npm run build"}' },
    { type: "custom_tool_call", call_id: "patch", name: "apply_patch", input: "*** Begin Patch" },
    { type: "function_call", call_id: "pending", name: "exec_command", arguments: "{}" },
  ];
  const previous = {
    id: 1, url: "/responses", startedAt: 1000, timeMs: 200,
    requestMessage: JSON.stringify({ client_metadata: { session_id: "a" }, input: [user] }),
    responseMessage: JSON.stringify({ id: "resp-a", output: calls }),
  };
  const current = {
    id: 3, url: "/responses", startedAt: 3000,
    requestMessage: JSON.stringify({ client_metadata: { session_id: "a" }, previous_response_id: "resp-a", input: [
      { type: "function_call_output", call_id: "history", output: "old" },
      { type: "function_call_output", call_id: "shell", output: "ok" },
      { type: "custom_tool_call_output", call_id: "patch", output: "ok" },
    ] }),
  };
  const interleaved = { ...previous, id: 2, startedAt: 2000,
    requestMessage: JSON.stringify({ client_metadata: { session_id: "b" }, input: [user] }) };
  const details = findOperationDetails(current, [current, interleaved, previous]);
  assert.equal(details.timeMs, 1800);
  assert.equal(details.calls.length, 2);
  assert.equal(details.calls[0].command, "npm run build");
  assert.equal(details.calls[1].command, "*** Begin Patch");
  assert.equal(findOperationDetails(current, [interleaved]), null);
  const wrongParent = { ...current, requestMessage: current.requestMessage.replace("resp-a", "resp-other") };
  assert.equal(findOperationDetails(wrongParent, [previous]), null);
});

test("operation time excludes new user turns and only measures matching tool continuations", () => {
  const operationTimeMs = (...args) => operationDetails(...args)?.timeMs ?? null;
  const user = { role: "user", content: "执行操作" };
  const call = { type: "function_call", call_id: "call-1", name: "exec" };
  const result = { type: "function_call_output", call_id: "call-1", output: "ok" };
  const previous = {
    url: "/responses", startedAt: 1000, timeMs: 200,
    requestMessage: JSON.stringify({ input: [user] }),
    responseMessage: JSON.stringify({ id: "resp-1", output: [call] }),
  };
  const current = (input, extra = {}) => ({
    url: "/responses", startedAt: 3000,
    requestMessage: JSON.stringify({ input, ...extra }),
  });
  assert.equal(operationTimeMs(current([user, call, result]), previous), 1800);
  assert.equal(operationTimeMs(current([user, call, result, user]), previous), null);
  assert.equal(operationTimeMs(current([user, { role: "user", content: "下一轮" }]), previous), null);
  assert.equal(operationTimeMs(current([user]), previous), null);
  assert.equal(operationTimeMs(current([user, { ...result, call_id: "other" }]), previous), null);
  assert.equal(operationTimeMs(current([result], { previous_response_id: "resp-1" }), previous), 1800);
  assert.equal(operationTimeMs(current([user, call, result]), { ...previous, inFlight: true }), null);
  assert.equal(operationTimeMs(current([user, call, result]), { ...previous, truncated: true }), null);
  assert.equal(operationTimeMs(current([user, call, result])), null);
});
const stream = (body) =>
  "200 OK\r\ncontent-type: text/event-stream\r\nx-request-id: abc:123\r\n\r\n" +
  body;
const event = (type, value) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;

test("request inspection separates headers, preserves values and reads role-based input", () => {
  const body = {
    model: "example",
    input: [
      {
        role: "user",
        type: "message",
        content: [{ type: "input_text", text: "你好\nC:\\test" }],
      },
      {
        role: "developer",
        type: "additional_tools",
        tools: [{ name: "example" }],
      },
    ],
  };
  const parsed = inspectMessage(
    "POST https://example.com/v1/responses\nx-meta: a:b\nx-meta: c\n\n" +
      JSON.stringify(body),
  );
  assert.equal(parsed.headers[0].value, "a:b");
  assert.equal(parsed.headers.length, 2);
  assert.equal(parsed.json.model, "example");
  const items = readableItems(parsed.json.input);
  assert.equal(items[0].text, "你好\nC:\\test");
  assert.equal(items[1].role, "developer");
  assert.equal(items[1].value.tools[0].name, "example");
});

test("SSE final output and usage supersede deltas without duplicate text", () => {
  const parsed = inspectMessage(
    stream(
      event("response.created", {
        response: { id: "r1", model: "example", output: [] },
      }) +
        event("response.output_text.delta", { delta: "Hi" }) +
        event("response.output_text.delta", { delta: "!" }) +
        event("response.completed", {
          response: {
            status: "completed",
            output: [{ role: "assistant", content: [{ text: "Hi!" }] }],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        }),
    ),
  );
  assert.equal(parsed.events.length, 4);
  assert.equal(parsed.response.model, "example");
  assert.equal(parsed.response.status, "completed");
  assert.equal(parsed.usage.total_tokens, 12);
  assert.equal(responseItems(parsed)[0].text, "Hi!");
});

test("live stream groups concurrent outputs and replaces deltas with done text", () => {
  const parsed = inspectMessage(
    stream(
      event("response.output_text.delta", { item_id: "a", delta: "Hel" }) +
        event("response.output_text.delta", { item_id: "b", delta: "Other" }) +
        event("response.output_text.delta", { item_id: "a", delta: "lo" }) +
        event("response.output_text.done", { item_id: "a", text: "Hello!" }),
    ),
  );
  const items = responseItems(parsed);
  assert.equal(items.length, 2);
  assert.equal(items[0].text, "Hello!");
  assert.equal(items[1].text, "Other");
});

test("multiline SSE data, comments, DONE and partial trailing frames are retained", () => {
  const parsed = inspectMessage(
    stream(
      ': keepalive\n\nevent: custom\ndata: {"a":\ndata: 1}\n\ndata: [DONE]\n\nevent: response.output_text.delta\ndata: {"delta":',
    ),
  );
  assert.equal(parsed.events.length, 3);
  assert.equal(parsed.events[0].value.a, 1);
  assert.equal(parsed.events[1].type, "done");
  assert.equal(parsed.events[2].incomplete, true);
  assert.equal(parsed.events[2].data, '{"delta":');
});

test("completed output items do not hide other items that are still streaming", () => {
  const parsed = inspectMessage(
    stream(
      event("response.output_text.delta", { item_id: "a", delta: "first" }) +
        event("response.output_item.done", {
          item: { id: "a", role: "assistant", content: [{ text: "first" }] },
        }) +
        event("response.output_text.delta", { item_id: "b", delta: "second" }),
    ),
  );
  assert.equal(
    responseItems(parsed)
      .map((item) => item.text)
      .join("|"),
    "first|second",
  );
});

test("serialized messages, invalid JSON and empty responses preserve their readable body", () => {
  const parsed = inspectMessage(
    JSON.stringify(
      '200 OK\r\ncontent-type: application/json\r\n\r\n{"output":[]}',
    ),
  );
  assert.equal(parsed.headers[0].name, "content-type");
  assert.equal(parsed.json.output.length, 0);
  for (const body of ["", "plain text", '{"broken":']) {
    assert.equal(inspectMessage(body).body, body);
  }
});

test("explicit response and call IDs allow endpoint changes and missing session metadata", () => {
  const source = captureRequest(1);
  const next = continuation(2, 1);
  next.url = 'https://other.example/responses';
  assert.equal(operationDetails(next, source).timeMs, 800);
  const body = JSON.parse(next.requestMessage);
  delete body.client_metadata;
  next.requestMessage = JSON.stringify(body);
  assert.equal(operationDetails(next, source).timeMs, 800);
  delete body.previous_response_id;
  next.requestMessage = JSON.stringify(body);
  assert.equal(operationDetails(next, source), null);
  assert.equal(operationDetails(continuation(2, 1, 'b'), source), null);
});

test("capture distinguishes waiting, rejected continuation, missing result and unavailable metrics", () => {
  const source = captureRequest(1);
  const pending = updateCapture({ items: [], operations: {} }, source);
  assert.equal(pending.operations[1].state, 'waiting');
  const wrongSession = updateCapture(pending, continuation(2, 1, 'b'));
  assert.equal(wrongSession.operations[1].state, 'unmatched');
  assert.match(wrongSession.operations[1].reason, /会话标识不同/);
  const truncated = updateCapture(pending, { ...continuation(2, 1), truncated: true });
  assert.equal(truncated.operations[1].state, 'unavailable');
  assert.match(truncated.operations[1].reason, /截断/);
  const missing = updateCapture(pending, captureRequest(2));
  assert.equal(missing.operations[1].state, 'unmatched');
  const confirmed = updateCapture(truncated, continuation(2, 1));
  assert.equal(confirmed.operations[1].state, 'confirmed');
  assert.equal(confirmed.operations[1].reason, undefined);
});

test("confirmed continuation preserves its matching evidence across stream updates and eviction", () => {
  const source = captureRequest(1);
  const next = continuation(2, 1);
  let capture = updateCapture(updateCapture({ items: [], operations: {} }, source), next);
  const proof = capture.operations[source.id];
  assert.equal(proof.continuationRequestId, next.id);
  assert.equal(proof.responseEndedAt, source.startedAt + source.timeMs);
  assert.equal(proof.continuationStartedAt, next.startedAt);
  assert.equal(proof.matchBasis, 'response_id');
  assert.equal(proof.matchedCallIds.length, 1);
  capture = updateCapture(capture, { ...source, responseBytes: 500 });
  assert.equal(capture.operations[source.id].continuationRequestId, next.id);
  assert.deepEqual(capture.operations[source.id].matchedCallIds, proof.matchedCallIds);
});
