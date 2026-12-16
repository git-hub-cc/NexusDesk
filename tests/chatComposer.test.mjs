import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/chat/ChatEditor.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("ChatEditor.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = new Map();
function visit(node) {
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      declarations.set(declaration.name.getText(ast), node.getText(ast));
    }
  }
  ts.forEachChild(node, visit);
}
visit(ast);
const sendSource = ["model", "size", "imageError", "overrides", "send"].map(name => {
  assert.ok(declarations.has(name), `Missing ChatEditor declaration: ${name}`);
  return declarations.get(name);
}).join("\n");
const code = ts.transpileModule(sendSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(mode, busy = false, messages = [], imageConfig = {}) {
  const reference = { name: "reference.png", url: "data:image/png;base64,original" };
  const state = { input: "原始请求", attachments: [reference], messages, busy, error: "", notice: "", showConfig: false };
  let sentImage;
  let sentContext;
  const revision = { current: 0 };
  let resolveRequest;
  let rejectRequest;
  let requests = 0;
  const activeRequest = { current: null };
  const listeners = new Map();
  const frames = new Map();
  const request = new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; });
  const setters = Object.fromEntries(Object.keys(state).map(key => [
    `set${key[0].toUpperCase()}${key.slice(1)}`,
    value => { state[key] = typeof value === "function" ? value(state[key]) : value; },
  ]));
  const context = {
    ...state, ...setters, mode, composerRevision: revision, composerHistory: { current: null }, imageImportLock: { current: false },
    canSend: true, ensureImageSummary: async () => "图片摘要",
    setTextAttachments: setters.setAttachments,
    setActiveHistoryId() {}, setStage() {}, composer: { current: { focus() {} } },
    imageOverrides: {}, imageModel: "test-image-model", imageSize: "1024x1024", customSize: "",
    config: { ready: true, save: { flush: async () => {} }, data: { text: { activeId: "text-id" }, image: { activeId: "image-id" } } },
    imageCount: 1, imageQuality: "", ...imageConfig,
    activeRequest, setTextRequest() {}, jumpToBottom() {},
    requestAnimationFrame: callback => { frames.set(1, callback); return 1; },
    cancelAnimationFrame: id => frames.delete(id),
    chatApi: {
      prepare: async () => {},
      cancel: async () => {},
      images: (content, references, options, size) => {
        sentImage = { content, references, options, size };
        requests++;
        return request;
      },
      complete: (_id, messages, options) => { assert.deepEqual(options, { profileId: "text-id" }); sentContext = messages; requests++; return request; },
    },
    listen: async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); },
  };
  const send = new Function(...Object.keys(context), `${code}\nreturn send;`)(...Object.values(context));
  return {
    state, reference, send: () => send({ preventDefault() {} }),
    edit(input, attachments) { revision.current++; state.input = input; state.attachments = attachments; },
    resolve: () => resolveRequest([{ name: "result.png", url: "data:image/png;base64,result" }]),
    reject: () => rejectRequest(new Error("请求失败")),
    requests: () => requests,
    sentImage: () => sentImage,
    sentContext: () => sentContext,
    async ready() { for (let i = 0; i < 10; i++) await Promise.resolve(); },
    delta(text) { listeners.get(`chat-stream-${activeRequest.current.id}`)?.({ payload: text }); },
    stop() { activeRequest.current.cancelled = true; },
    listeners,
  };
}

test("后续请求在历史图片位置使用摘要，仅新消息携带原图", async () => {
  const h = harness("text", false, [{
    role: "user", content: "上一张图片", mode: "text",
    images: [{ name: "old.png", url: "data:image/png;base64,old" }],
  }, { role: "assistant", content: "已收到" }]);
  const pending = h.send();
  await h.ready();
  const context = h.sentContext();
  assert.equal(context[0].imageUrls, undefined);
  assert.match(context[0].content, /上一张图片\n\n\[图片 1：old.png\]\n图片摘要/);
  assert.deepEqual(context.at(-1).imageUrls, [h.reference.url]);
  h.delta("收到");
  h.resolve();
  await pending;
});

test("停止后保留部分回复，忽略迟到内容并清理监听器", async () => {
  const h = harness("text");
  const pending = h.send();
  await h.ready();
  h.delta("已收到的内容");
  h.stop();
  h.delta("迟到内容");
  h.resolve();
  await pending;
  assert.equal(h.state.messages.at(-1).content, "已收到的内容");
  assert.equal(h.state.notice, "已停止生成");
  assert.equal(h.state.busy, false);
  assert.equal(h.listeners.size, 0);
});

test("未收到首字时停止仍保留本轮用户消息", async () => {
  const h = harness("text");
  const pending = h.send();
  h.stop();
  h.resolve();
  await pending;
  assert.equal(h.state.messages[0].content, "原始请求");
  assert.equal(h.state.error, "");
});

test("图片配置无效时展开配置并保留草稿，不发送请求", async () => {
  for (const config of [{ imageModel: "custom" }, { imageSize: "custom", customSize: "0x720" }]) {
    const composer = harness("image", false, [], config);
    composer.resolve();
    await composer.send();
    assert.equal(composer.requests(), 0);
    assert.equal(composer.state.showConfig, true);
    assert.equal(composer.state.input, "原始请求");
    assert.deepEqual(composer.state.attachments, [composer.reference]);
  }
});

test("图片请求传递自定义模型、规范化尺寸、生成数量和质量", async () => {
  const composer = harness("image", false, [], {
    imageModel: "custom", imageOverrides: { model: " custom-model " },
    imageSize: "custom", customSize: " 1280 × 720 ", imageCount: 3, imageQuality: "high",
  });
  composer.resolve();
  await composer.send();
  assert.deepEqual(composer.sentImage(), {
    content: "原始请求", references: [composer.reference], size: "1280x720",
    options: { profileId: "image-id", model: "custom-model", count: 3, quality: "high" },
  });
});

test("图片请求完成后保留等待期间准备的文字和参考图", async () => {
  const h = harness("image");
  const pending = h.send();
  assert.equal(h.state.input, "");
  assert.deepEqual(h.state.attachments, []);
  await h.ready();
  assert.equal(h.sentImage().options.quality, undefined);
  const images = [{ name: "next.png", url: "data:image/png;base64,next" }];
  h.edit("下一条请求", images);
  h.resolve();
  await pending;
  assert.equal(h.state.input, "下一条请求");
  assert.deepEqual(h.state.attachments, images);
  assert.equal(h.state.busy, false);
});

for (const mode of ["image", "text"]) {
  test(`${mode} 请求失败后保留新草稿，包括主动清空的内容`, async () => {
    for (const input of ["新的草稿", ""]) {
      const h = harness(mode);
      const pending = h.send();
      const images = [{ name: "next.png", url: "data:image/png;base64,next" }];
      h.edit(input, images);
      h.reject();
      await pending;
      assert.equal(h.state.input, input);
      assert.deepEqual(h.state.attachments, images);
      assert.equal(h.state.busy, false);
    }
  });

  test(`${mode} 请求失败且未编辑草稿时恢复原始请求`, async () => {
    const h = harness(mode);
    const pending = h.send();
    h.reject();
    await pending;
    assert.equal(h.state.input, "原始请求");
    assert.deepEqual(h.state.attachments, [h.reference]);
  });

  test(`${mode} 请求进行中阻止再次发送`, async () => {
    const h = harness(mode, true);
    await h.send();
    assert.equal(h.requests(), 0);
    assert.equal(h.state.input, "原始请求");
  });
}
