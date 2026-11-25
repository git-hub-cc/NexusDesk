import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/chat/ChatEditor.tsx", import.meta.url), "utf8");
const sendSource = source.slice(source.indexOf("  const send = async"), source.indexOf("\n  return <div className={`chat-page"));
const code = ts.transpileModule(sendSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(mode, busy = false) {
  const reference = { name: "reference.png", url: "data:image/png;base64,original" };
  const state = { input: "原始请求", attachments: [reference], messages: [], busy, error: "", notice: "" };
  const revision = { current: 0 };
  let resolveRequest;
  let rejectRequest;
  let requests = 0;
  const request = new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; });
  const setters = Object.fromEntries(Object.keys(state).map(key => [
    `set${key[0].toUpperCase()}${key.slice(1)}`,
    value => { state[key] = typeof value === "function" ? value(state[key]) : value; },
  ]));
  const context = {
    ...state, ...setters, mode, composerRevision: revision, imageImportLock: { current: false },
    setActiveHistoryId() {}, setStage() {}, composer: { current: { focus() {} } },
    imageOverrides: {}, imageSize: "1024x1024", overrides: {},
    chatApi: {
      images: () => { requests++; return request; },
      complete: () => { requests++; return request; },
    },
    listen: async () => () => {},
  };
  const send = new Function(...Object.keys(context), `${code}\nreturn send;`)(...Object.values(context));
  return {
    state, reference, send: () => send({ preventDefault() {} }),
    edit(input, attachments) { revision.current++; state.input = input; state.attachments = attachments; },
    resolve: () => resolveRequest([{ name: "result.png", url: "data:image/png;base64,result" }]),
    reject: () => rejectRequest(new Error("请求失败")),
    requests: () => requests,
  };
}

test("图片请求完成后保留等待期间准备的文字和参考图", async () => {
  const h = harness("image");
  const pending = h.send();
  assert.equal(h.state.input, "");
  assert.deepEqual(h.state.attachments, []);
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
