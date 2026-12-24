import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
const handlerSource = source.slice(source.indexOf("    let closing = false;"),
  source.indexOf("\n  }\n  ReactDOM.createRoot"))
  .replaceAll('await import("./stores/workspaceStore")', "workspace");
const handlerScript = ts.transpileModule(handlerSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

async function harness(search = "") {
  const calls = [];
  let handler, finishStop;
  const state = { allowClose: true, failSave: false, failStop: false };
  const stopped = new Promise(resolve => { finishStop = resolve; });
  const host = {
    async onCloseRequested(callback) { handler = callback; },
    async close() { calls.push("close"); await handler({ preventDefault() {} }); },
  };
  const workspace = {
    async confirmOpenDatabaseChanges() { calls.push("confirm"); return state.allowClose; },
    async flushPendingWrites() {
      calls.push("files");
      if (state.failSave) throw new Error("save conflict");
    },
  };
  const useWorkspaceStore = { getState: () => ({ rootPath: null }) };
  const bindings = {
    window: { location: { search } },
    getCurrentWindow: () => host, workspace, useWorkspaceStore,
    setRestartPreparation() {},
    showError: message => calls.push(message),
    snapshotUI() {},
    async flushSettingsAutosaves() { calls.push("autosaves"); },
    async flushGlobalSettings() { calls.push("settings"); },
    async invoke(command) {
      assert.equal(command, "mirror_close_window");
      calls.push("stop");
      if (state.failStop) throw new Error("stop failed");
      await stopped;
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction(...Object.keys(bindings), handlerScript)(...Object.values(bindings));
  return { state, calls, finishStop, close: () => handler({ preventDefault() { calls.push("prevent"); } }) };
}

test("window closure waits for Android cleanup after saving and ignores duplicate requests", async () => {
  const h = await harness();
  const closing = h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls, ["prevent", "confirm", "files", "autosaves", "settings", "stop"]);
  await h.close();
  assert.equal(h.calls.filter(call => call === "stop").length, 1);
  assert.equal(h.calls.includes("close"), false);
  h.finishStop();
  await closing;
  assert.equal(h.calls.at(-1), "close");
});

test("closing a snapshot window saves settings and skips Android cleanup", async () => {
  const h = await harness("?snapshot=1");
  await h.close();
  assert.deepEqual(h.calls, ["prevent", "confirm", "files", "autosaves", "settings", "close"]);
});

test("cancelling window closure keeps the Android connection intact", async () => {
  const h = await harness();
  h.state.allowClose = false;
  await h.close();
  assert.deepEqual(h.calls, ["prevent", "confirm"]);
});

test("file save failure reports the conflict and allows closure after retry", async () => {
  const h = await harness();
  h.state.failSave = true;
  await h.close();
  assert.equal(h.calls.includes("stop"), false);
  assert.equal(h.calls.includes("close"), false);
  assert.match(h.calls.at(-1), /文件保存失败[\s\S]*save conflict/);
  h.state.failSave = false;
  h.finishStop();
  await h.close();
  assert.equal(h.calls.at(-1), "close");
});

test("Android cleanup failure keeps the window open and allows retry", async () => {
  const h = await harness();
  h.state.failStop = true;
  await h.close();
  assert.equal(h.calls.includes("close"), false);
  assert.match(h.calls.at(-1), /安卓连接清理失败/);
  h.state.failStop = false;
  h.finishStop();
  await h.close();
  assert.equal(h.calls.at(-1), "close");
});
