import assert from "node:assert/strict";
import test from "node:test";
import { moduleUrl } from "./helpers/loadSource.mjs";

test("editor fullscreen keeps the display awake and preserves shortcut priority", async t => {
  const state = [];
  const wakeRequests = [];
  let fullscreen = false;
  let maximized = true;
  let slot = 0;
  let nativeShortcut;
  const cleanupEffects = [];
  const mock = {
    useState(initial) {
      const index = slot++;
      state[index] ??= initial;
      return [state[index], value => { state[index] = value; }];
    },
    useRef(initial) {
      const index = slot++;
      return state[index] ??= { current: initial };
    },
    useCallback: callback => callback,
    useEffect(effect) {
      const cleanup = effect();
      if (cleanup) cleanupEffects.push(cleanup);
    },
    invoke: async (command, args) => {
      if (command === "editor_keep_display_awake") wakeRequests.push(args.enabled);
      return false;
    },
    isTauri: () => true,
    showError: assert.fail,
    getCurrentWindow: () => ({
      isFullscreen: async () => fullscreen,
      isMaximized: async () => maximized,
      setFullscreen: async value => {
        fullscreen = value;
        if (value) maximized = false;
      },
      maximize: async () => { maximized = true; },
      listen: async (_name, callback) => {
        nativeShortcut = callback;
        return () => {};
      },
    }),
  };
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    fullscreenElement: null,
    hidden: false,
    async exitFullscreen() {
      this.fullscreenElement = null;
    },
  });
  Object.assign(globalThis, { window, document, __editorFullscreenTest: mock });
  t.after(() => {
    cleanupEffects.reverse().forEach(cleanup => cleanup());
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.__editorFullscreenTest;
  });

  const bindings = name => `data:text/javascript,${encodeURIComponent(`export const { ${name} } = globalThis.__editorFullscreenTest;`)}`;
  const { useEditorFullscreen } = await import(moduleUrl("hooks/useEditorFullscreen.ts", {
    react: bindings("useState, useRef, useCallback, useEffect"),
    "@tauri-apps/api/core": bindings("invoke, isTauri"),
    "@tauri-apps/api/window": bindings("getCurrentWindow"),
    "@/utils/dialogs": bindings("showError"),
  }));
  const render = () => {
    cleanupEffects.splice(0).reverse().forEach(cleanup => cleanup());
    slot = 0;
    return useEditorFullscreen(true);
  };
  const key = (name, props = {}, handled = false) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: name }, props);
    if (handled) event.preventDefault();
    window.dispatchEvent(event);
    return event;
  };
  const wait = () => new Promise(resolve => setImmediate(resolve));

  const first = render();
  assert.equal(key("Escape").defaultPrevented, false);
  document.fullscreenElement = {};
  assert.equal(key("F11").defaultPrevented, true);
  await wait();
  assert.equal(document.fullscreenElement, null);
  assert.equal(fullscreen, false);
  assert.deepEqual(wakeRequests, []);

  await first.toggle();
  assert.equal(render().fullscreen, true);
  await wait();
  assert.deepEqual(wakeRequests, [true]);
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await wait();
  assert.deepEqual(wakeRequests, [true, false, true]);
  assert.equal(key("Escape", { repeat: true }).defaultPrevented, false);
  key("Escape", {}, true);
  document.fullscreenElement = {};
  assert.equal(key("Escape").defaultPrevented, false);
  assert.equal(key("F11", { repeat: true }).defaultPrevented, true);
  await wait();
  assert.ok(document.fullscreenElement);
  key("F11");
  await wait();
  assert.equal(document.fullscreenElement, null);
  assert.equal(fullscreen, true);
  assert.deepEqual(wakeRequests, [true, false, true]);

  assert.equal(key("Escape").defaultPrevented, true);
  await wait();
  assert.equal(fullscreen, false);
  assert.equal(maximized, true);
  assert.equal(render().fullscreen, false);
  await wait();
  assert.deepEqual(wakeRequests, [true, false, true, false]);

  nativeShortcut({ payload: "Escape" });
  await wait();
  assert.equal(fullscreen, false);
  nativeShortcut({ payload: "F11" });
  await wait();
  assert.equal(fullscreen, true);
  nativeShortcut({ payload: "Escape" });
  await wait();
  assert.equal(fullscreen, true);
  nativeShortcut({ payload: "F11" });
  await wait();
  assert.equal(fullscreen, false);
});
