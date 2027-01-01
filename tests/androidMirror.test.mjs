import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8")
  .replace(/^import .*;\r?$/gm, "").replace(/^export /gm, "").replaceAll("import.meta.url", '"file:///androidMirror.test.mjs"'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
const EXIT_MIRROR_FULLSCREEN = "nexusdesk-exit-mirror-fullscreen";
const metrics = new Function(`${compile("../src/components/editor/android/mirrorVideoMetrics.ts")}\nreturn { MirrorVideoMetrics, TimingSamples, readMirrorVideoPacket };`)();
const flatten = node => Array.isArray(node) ? node.flatMap(flatten)
  : node && typeof node === "object" ? [node, ...flatten(node.children)] : [];

test("moving the mirror tab across panes preserves its React key and inactive tabs stay mounted", () => {
  const tab = { id: "nexusdesk:mirror", browser: { url: "nexusdesk:mirror" } };
  const state = { leftTabs: [], rightTabs: [tab], activeLeftTabId: null, activeRightTabId: tab.id, isSplitMode: true };
  let sessions = new Set();
  const previous = { current: [] };
  const useState = () => [sessions, update => { sessions = update(sessions); }];
  const render = new Function("React", "useShallow", "useWorkspaceStore", "MIRROR_HOME", "useState", "useCallback", "useRef", "useLayoutEffect", `${compile("../src/components/editor/android/AndroidMirrorWorkspace.tsx")}\nreturn AndroidMirrorWorkspace;`)(React, x => x, selector => selector(state), tab.id, useState, callback => callback, () => previous, callback => callback());
  const panel = () => flatten(render()).find(node => node.props.pane);
  const original = panel();
  assert.equal(original.props.active, true);
  state.rightTabs = []; state.leftTabs = [tab]; state.activeLeftTabId = tab.id;
  assert.equal(panel().props.key, original.props.key);
  assert.equal(panel().type, original.type);
  assert.equal(panel().props.pane, "left");
  state.activeLeftTabId = "note";
  assert.equal(panel().props.active, false);
  panel().props.onSessionChange(tab.id, true);
  state.leftTabs = [];
  assert.equal(panel().props.key, original.props.key);
  assert.equal(panel().props.tabOpen, false);
  state.leftTabs = [tab];
  assert.equal(panel().props.key, original.props.key);
  assert.equal(panel().props.tabOpen, true);
  state.rightTabs = [tab];
  const right = flatten(render()).find(node => node.props.pane === "right");
  right.props.onSessionChange(right.props.id, true);
  state.leftTabs = [{ id: "note" }];
  const afterClose = flatten(render());
  assert.equal(afterClose.find(node => node.props.tabOpen === true).props.key, right.props.key);
  assert.equal(afterClose.find(node => node.props.tabOpen === false).props.key, original.props.key);
  state.leftTabs = [];
  state.rightTabs = [];
  right.props.onSessionChange(tab.id, false);
  right.props.onSessionChange(right.props.id, false);
  assert.equal(panel(), undefined);
});

class MirrorElement extends EventTarget {
  constructor(closest = () => null) {
    super();
    this.closest = closest;
  }
}

function harness({ audioStart = () => {}, updateAudioApps = () => true, tabAudioStart = ({ events }) => events.onmessage("ready"), toggleScreenPower = () => {}, delayedStart = false, delayedStop = false, delayedAudioClose = false, delayedScreenOff = false, delayedKey = false, controlledTimeouts = false, discover = () => [{ serial: "phone", status: "device", model: "Phone" }], initiallyFullscreen = false, initiallyMaximized = false, recentAppsInvoke, hasSecondary = () => false, runGesture = () => "completed", rememberedWifi } = {}) {
  const states = [], refs = [], effects = [], calls = [], decoders = [];
  const audioEvents = [];
  const timers = new Set();
  const listeners = new Map(), fullscreenCalls = [];
  const windowListeners = new Map(), timeouts = new Map();
  const keyboardState = { visible: false };
  let secondaryPageChanged = false;
  const host = {
    async listen(event, callback) {
      assert.equal(event, "desktop-clipboard-changed");
      clipboardEvent = callback;
      return () => { clipboardEvent = undefined; };
    },
    fullscreen: initiallyFullscreen,
    maximized: initiallyMaximized,
    alwaysOnTop: false,
    async isFullscreen() { return this.fullscreen; },
    async isMaximized() { return this.maximized; },
    async isAlwaysOnTop() { return this.alwaysOnTop; },
    async setAlwaysOnTop(value) { this.alwaysOnTop = value; },
    async maximize() { this.maximized = true; },
    async unmaximize() { this.maximized = false; },
    async toggleMaximize() { this.maximized = !this.maximized; },
    async setFullscreen(value) {
      this.fullscreen = value;
      // Windows 原生全屏可能丢失最大化标志。
      if (value) this.maximized = false;
      fullscreenCalls.push(value);
    },
  };
  const document = {
    hidden: false, fullscreenElement: null,
    createElement() {
      let canvas;
      return { getContext: () => ({
        drawImage: source => { canvas = source; },
        getImageData: (_x, _y, width, height) => {
          const data = new Uint8ClampedArray(width * height * 4).fill(canvas.tone);
          if (canvas.detail) {
            for (let row = 0; row < 4; row++) data.fill(255, row * width * 4, (row * width + 4) * 4);
          }
          return { data };
        },
      }) };
    },
    focused: true, hasFocus() { return this.focused; },
    addEventListener(name, callback) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(callback); },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback); },
    async exitFullscreen() { throw new Error("DOM fullscreen must not be used by the mirror"); },
  };
  const panel = { async requestFullscreen() { throw new Error("DOM fullscreen must not be used by the mirror"); } };
  const drawnFrames = [];
  const stage = Object.assign(new MirrorElement(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 560, height: 1000 }),
  });
  const canvas = Object.assign(new MirrorElement(), {
    width: 300, height: 150, clientHeight: 960, tone: 0, focus() {}, setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 540, height: 960 }),
    getContext: () => ({
      drawImage: frame => { canvas.tone = frame.tone ?? 0; canvas.detail = frame.detail; drawnFrames.push(frame); }, clearRect() {},
    }),
  });
  let si = 0, ri = 0, ei = 0, currentChannel, deviceEvents, releaseStart, releaseStop, releaseAudioClose, releaseScreenOff, releaseKey, now = 0;
  let clipboardEvent, clipboardText = "";
  const start = delayedStart ? new Promise(resolve => { releaseStart = resolve; }) : Promise.resolve();
  const stop = delayedStop ? new Promise(resolve => { releaseStop = resolve; }) : Promise.resolve();
  const audioClose = delayedAudioClose ? new Promise(resolve => { releaseAudioClose = resolve; }) : Promise.resolve();
  const screenOff = delayedScreenOff ? new Promise(resolve => { releaseScreenOff = resolve; }) : Promise.resolve();
  const key = delayedKey ? new Promise(resolve => { releaseKey = resolve; }) : Promise.resolve();
  const audioState = { deviceSerial: "", devices: null, labels: {}, mirrorAudioByPane: { left: null, right: null } };
  const mirrorTab = { browser: { url: "nexusdesk:mirror" } };
  const workspaceState = { leftTabs: [mirrorTab], rightTabs: [] };
  const hasAndroidMirrorTab = state => state.leftTabs.includes(mirrorTab) || state.rightTabs.includes(mirrorTab);
  const useWorkspaceStore = Object.assign(selector => selector(workspaceState), { getState: () => workspaceState });
  const bindings = {
    WheelEvent: { DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 },
    useAndroidTabAudioStore: Object.assign(selector => selector(audioState), {
      getState: () => audioState,
      setState: patch => Object.assign(audioState, typeof patch === "function" ? patch(audioState) : patch),
    }),
    ...metrics, EXIT_MIRROR_FULLSCREEN,
    React, TextEncoder, crypto, document, Element: MirrorElement, HTMLElement: MirrorElement,
    performance: { now: () => now }, getCurrentWindow: () => host,
    MirrorAudio: class { async resume() {} reset() { audioEvents.push("reset"); } play() { audioEvents.push("play"); } close() { audioEvents.push("close"); return audioClose; } },
    setInterval: callback => { timers.add(callback); return callback; },
    clearInterval: callback => timers.delete(callback),
    window: {
      VideoDecoder: true,
      setTimeout(callback, delay) { const id = {}; timeouts.set(id, { callback, at: now + delay }); return id; },
      clearTimeout(id) { timeouts.delete(id); },
      addEventListener(name, callback) { if (!windowListeners.has(name)) windowListeners.set(name, new Set()); windowListeners.get(name).add(callback); },
      removeEventListener(name, callback) { windowListeners.get(name)?.delete(callback); },
    },
    useState: initial => {
      const i = si++; if (!(i in states)) states[i] = initial;
      return [states[i], value => { states[i] = typeof value === "function" ? value(states[i]) : value; }];
    },
    useRef: initial => { const i = ri++; return refs[i] ??= { current: initial }; },
    useEffect: (callback, deps) => {
      const i = ei++, old = effects[i];
      if (!old || deps.some((d, j) => d !== old.deps[j])) effects[i] = { callback, deps, pending: true, cleanup: old?.cleanup };
    },
    Channel: class {},
    VideoDecoder: class {
      state = "unconfigured"; decodeQueueSize = 0; chunks = [];
      constructor(options) { this.options = options; decoders.push(this); }
      configure(config) { this.config = config; this.state = "configured"; }
      decode(chunk) { this.chunks.push(chunk); }
      reset() { this.state = "unconfigured"; }
      close() { this.state = "closed"; }
    },
    EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } },
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === "mirror_devices") return discover();
      if (command === "mirror_track_devices") { deviceEvents = args.events; return; }
      if (command === "read_text_clipboard") return clipboardText;
      if (command === "mirror_keyboard_visible") return keyboardState.visible;
      if (command === "mirror_connect_wifi") return "192.168.1.20:5555";
      if (command === "mirror_start") { currentChannel = args.channel; return start; }
      if (command === "android_restore_app_window") return true;
      if (command === "mirror_secondary_page_changed") return secondaryPageChanged;
      if (command === "mirror_audio_start") return audioStart(args);
      if (command === "mirror_audio_update_apps") return updateAudioApps(args);
      if (command === "mirror_secondary_audio_state") {
        const state = await hasSecondary(args.serial);
        return typeof state === "boolean" ? { active: state, apps: [] } : state;
      }
      if (command === "android_tab_audio_start") return tabAudioStart(args);
      if (command === "mirror_stop") return stop;
      if (command === "mirror_run_gesture") return runGesture(args);
      if (command === "mirror_toggle_screen_power") return toggleScreenPower();
      if (command === "mirror_control" && args.data[0] === 10 && args.data[1] === 0) return screenOff;
      if (command === "mirror_control" && args.data[0] === 0) return key;
    },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  };
  Object.assign(bindings, new Function("create", "Channel", "invoke", "navigator", "crypto", "showError", "MIRROR_HOME", "MUSIC_HOME", "VIDEO_HOME", "useAndroidAlertStore", "MirrorAudio", "hasAndroidMirrorTab", "useWorkspaceStore", "performance", "window", `
    ${compile("../src/stores/androidTabAudioStore.ts")}
    return { refreshAndroidDevices, listConnectedAndroidDevices, watchAndroidDevices, refreshMirrorAudioRoute, registerMirrorAudio, restoreMirrorAudio, toggleMirrorPhoneAudio, startAndroidTabAudio, stopAndroidTabAudio };
  `)(initialize => {
    Object.assign(audioState, initialize());
    return bindings.useAndroidTabAudioStore;
  }, bindings.Channel, bindings.invoke, { platform: "Win32" },
    crypto, () => {}, "nexusdesk:mirror", "nexusdesk:music", "nexusdesk:video", { getState: () => ({}) }, bindings.MirrorAudio, hasAndroidMirrorTab, useWorkspaceStore, bindings.performance, bindings.window));
  if (controlledTimeouts) {
    bindings.setTimeout = (callback, delay) => { const id = {}; timeouts.set(id, { callback, at: now + delay }); return id; };
    bindings.clearTimeout = id => timeouts.delete(id);
  }
  bindings.useLayoutEffect = bindings.useEffect;
  bindings.createMirrorInitialPageTracker = new Function("document", "setTimeout", "clearTimeout", `
    ${compile("../src/components/editor/android/mirrorInitialPage.ts")}
    return createMirrorInitialPageTracker;
  `)(document, bindings.setTimeout ?? setTimeout, bindings.clearTimeout ?? clearTimeout);
  bindings.useGlobalPreference = (key, normalize) => bindings.useState(normalize(key === "nexusdesk.android.rememberedWifi" ? rememberedWifi : undefined));
  for (const name of ["ArrowLeft", "Crosshair", "Move", "Plug", "Unplug", "Usb", "Wifi", "X", "House", "Square", "Power", "RefreshCw", "Maximize", "Minimize", "Pin", "FolderOpen", "History", "Package", "Volume2", "VolumeX", "PanelErrorBoundary", "AndroidFileManager", "AndroidAppManager", "AndroidRecentApps"]) bindings[name] = name;
  bindings.DropdownMenu = Object.fromEntries(["Root", "Trigger", "Portal", "Content", "Item"].map(name => [name, `DropdownMenu.${name}`]));
  bindings.localStorage = { getItem: () => null };
  const Component = new Function(...Object.keys(bindings), `${compile("../src/components/editor/android/AndroidMirrorPanel.tsx")}\nreturn AndroidMirrorPanel;`)(...Object.values(bindings));
  const alertStore = Object.assign(() => ({}), { getState: () => ({}) });
  const settingsBindings = {
    ...bindings, hasAndroidMirrorTab, useWorkspaceStore, useAndroidAlertStore: alertStore,
    useTerminalStore: selector => selector({ sessions: [] }), useCallback: callback => callback,
    SettingsPage: "SettingsPage", androidAlertVolumeKey: "", normalizeAndroidAlertVolume: () => 100,
  };
  const Settings = new Function(...Object.keys(settingsBindings), `${compile("../src/components/layout/AndroidConnectionSettings.tsx")}\nreturn AndroidConnectionSettings;`)(...Object.values(settingsBindings));
  const runEffects = (start, end) => effects.slice(start, end).forEach(effect => {
    if (effect.pending) { effect.cleanup?.(); effect.pending = false; effect.cleanup = effect.callback(); }
  });
  const renderSettings = () => {
    si = ri = ei = 100;
    const tree = Settings();
    runEffects(100, 200);
    return flatten(tree);
  };
  let RecentApps;
  if (recentAppsInvoke) {
    const recentBindings = {
      ...bindings, Minus: "Minus", invoke: recentAppsInvoke,
      window: { ...bindings.window, setInterval: bindings.setInterval, clearInterval: bindings.clearInterval },
      useCallback: (callback, deps) => {
        const entry = bindings.useRef({ callback, deps });
        if (deps.some((dep, index) => dep !== entry.current.deps[index])) entry.current = { callback, deps };
        return entry.current.callback;
      },
    };
    RecentApps = new Function(...Object.keys(recentBindings), `${compile("../src/components/editor/android/AndroidRecentApps.tsx")}\nreturn AndroidRecentApps;`)(...Object.values(recentBindings));
  }
  const renderRecentApps = ({ onOpenWindow = () => {}, onMinimize = () => {} } = {}) => {
    si = ri = ei = 200;
    const tree = RecentApps({ serial: "phone", deviceReady: true, maxSize: 1080, visible: true, onOpenWindow, onMinimize });
    runEffects(200);
    return flatten(tree);
  };
  const render = (active = true, pane = "left", secondary, tabOpen = true) => {
    si = ri = ei = 0;
    const tree = Component({ active, pane, secondary, tabOpen });
    tree.props.ref.current = panel;
    const nodes = flatten(tree);
    const screen = nodes.find(node => node.type === "canvas");
    screen.props.ref.current = canvas;
    nodes.find(node => node.children.includes(screen)).props.ref.current = stage;
    runEffects(0, 100);
    return nodes;
  };
  const packet = (flags, bytes, sentAtMs) => {
    const buffer = new ArrayBuffer(12 + bytes.length + (sentAtMs === undefined ? 0 : 8));
    new DataView(buffer).setBigUint64(0, BigInt(flags) << 56n | 123n);
    new DataView(buffer).setUint32(8, bytes.length);
    new Uint8Array(buffer).set(bytes, 12);
    if (sentAtMs !== undefined) new DataView(buffer).setBigUint64(12 + bytes.length, BigInt(sentAtMs));
    currentChannel.onmessage(buffer);
  };
  return { render, renderSettings, renderRecentApps, workspaceState, mirrorTab, audioState, startTabAudio: bindings.startAndroidTabAudio, stopTabAudio: bindings.stopAndroidTabAudio, calls, audioEvents, decoders, canvas, drawnFrames, releaseStart, releaseStop, releaseAudioClose, releaseScreenOff, releaseKey, packet, document, host, fullscreenCalls,
    refreshDevices: bindings.refreshAndroidDevices,
    wheel(deltaY, { target = stage, clientX = 5, clientY = 260, ...extra } = {}) {
      document.elementFromPoint = (x, y) => x === clientX && y === clientY ? target : null;
      const event = Object.assign(new Event("wheel", { cancelable: true }), {
        deltaY, deltaMode: 0, clientX, clientY, ...extra,
      });
      // Node 的 EventTarget 不支持冒泡，在容器派发时保留原始命中元素。
      Object.defineProperty(event, "target", { value: target });
      stage.dispatchEvent(event);
      return event.defaultPrevented;
    },
    deviceChange: (healthy = true) => deviceEvents?.onmessage(healthy),
    clipboardChange: text => { clipboardText = text; clipboardEvent?.(); },
    listConnectedDevices: bindings.listConnectedAndroidDevices,
    registerMirrorAudio: bindings.registerMirrorAudio,
    toggleMirrorPhoneAudio: bindings.toggleMirrorPhoneAudio,
    setKeyboardVisible: visible => { keyboardState.visible = visible; },
    setSecondaryPageChanged: changed => { secondaryPageChanged = changed; },
    blur: () => { document.focused = false; windowListeners.get("blur")?.forEach(callback => callback()); },
    requestMirrorFullscreenExit: () => {
      const detail = {};
      windowListeners.get(EXIT_MIRROR_FULLSCREEN)?.forEach(callback => callback({ detail }));
      return detail.pending;
    },
    runTimeouts: async ms => {
      now += ms;
      for (const [id, timer] of [...timeouts]) if (timer.at <= now) { timeouts.delete(id); timer.callback(); }
      await tick();
    },
    visibility: hidden => { document.hidden = hidden; listeners.get("visibilitychange")?.forEach(callback => callback()); }, advance: ms => { now += ms; }, poll: () => timers.forEach(callback => callback()), unmount: () => effects.forEach(effect => effect.cleanup?.()) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const connect = tree => tree.find(node => node.type === "button" && node.props["aria-label"] === "连接").props.onClick();
const screenPowerButton = tree => tree.find(node => node.type === "button" && node.props["aria-label"] === "手机屏幕电源");

test("closing the Android tab keeps its audio until the last secondary session ends", async () => {
  const apps = [{ package: "com.example.one", user_id: 0 }, { package: "com.example.two", user_id: 0 }];
  const h = harness({
    controlledTimeouts: true,
    hasSecondary: serial => ({ active: serial === "phone" && apps.length > 0, apps }),
  });
  const audioStarts = () => h.calls.filter(call => call.command === "mirror_audio_start");
  const audioUpdates = () => h.calls.filter(call => call.command === "mirror_audio_update_apps");
  h.render();
  await tick();
  connect(h.render());
  await tick();

  h.render(false, "left", undefined, false);
  await tick();
  assert.equal(h.calls.findLast(call => call.command === "mirror_visible").args.visible, false);
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  assert.equal(h.audioEvents.includes("close"), false);
  assert.deepEqual(audioStarts().map(call => call.args.secondaryOnly), [false]);
  assert.deepEqual(audioUpdates().map(call => call.args.secondaryOnly), [true]);

  await h.runTimeouts(1000);
  assert.equal(audioUpdates().length, 1);
  apps.pop();
  await h.runTimeouts(1000);
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  assert.equal(audioStarts().length, 1);
  assert.deepEqual(audioUpdates().map(call => call.args.secondaryOnly), [true, true]);
  apps.pop();
  await h.runTimeouts(1000);
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), true);
  assert.equal(h.audioEvents.includes("close"), true);
  h.unmount();
});

test("reopening the Android tab restores device capture on the same audio stream", async () => {
  const h = harness({ controlledTimeouts: true, hasSecondary: () => true });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  h.render();
  await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").length, 1);
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_audio_update_apps")
    .map(({ args }) => args.secondaryOnly), [true, false]);
  h.unmount();
});

test("Android without in-place audio updates keeps the existing device capture", async () => {
  const h = harness({ controlledTimeouts: true, hasSecondary: () => true, updateAudioApps: () => false });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  await h.runTimeouts(1000);
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_audio_start")
    .map(({ args }) => args.secondaryOnly), [false]);
  assert.equal(h.calls.filter(call => call.command === "mirror_audio_update_apps").length, 1);
  assert.equal(h.calls.some(call => call.command === "mirror_audio_stop"), false);
  h.render();
  await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").length, 1);
  h.unmount();
});

test("an unchanged secondary app list is retried after a temporary rule update error", async () => {
  let attempts = 0;
  const h = harness({
    controlledTimeouts: true,
    hasSecondary: () => ({ active: true, apps: [{ package: "com.example.one", user_id: 0 }] }),
    updateAudioApps: () => {
      if (++attempts === 1) throw new Error("temporary Android error");
      return true;
    },
  });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  assert.equal(attempts, 1);
  await h.runTimeouts(1000);
  assert.equal(attempts, 2);
  await h.runTimeouts(1000);
  assert.equal(attempts, 2);
  assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").length, 1);
  h.unmount();
});

test("an ended audio stream is restarted with the current secondary app list", async () => {
  const h = harness({ controlledTimeouts: true, hasSecondary: () => true });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  const starts = () => h.calls.filter(call => call.command === "mirror_audio_start");
  starts()[0].args.channel.onmessage(new ArrayBuffer(0));
  await h.runTimeouts(1000);
  assert.deepEqual(starts().map(({ args }) => args.secondaryOnly), [false, true]);
  h.unmount();
});

test("reopening the Android tab restores device capture after an in-flight rule update", async () => {
  let finishUpdate;
  const h = harness({
    controlledTimeouts: true,
    hasSecondary: () => true,
    updateAudioApps: ({ secondaryOnly }) => secondaryOnly
      ? new Promise(resolve => { finishUpdate = resolve; })
      : true,
  });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  h.render();
  finishUpdate(true);
  await tick();
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_audio_update_apps")
    .map(({ args }) => args.secondaryOnly), [true, false]);
  assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").length, 1);
  h.unmount();
});

test("reopening the Android tab restores its previous phone playback mode", async () => {
  const h = harness({ controlledTimeouts: true, hasSecondary: () => true });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render();
  h.audioState.mirrorAudioByPane.left.toggle();
  await tick();
  h.render(false, "left", undefined, false);
  await tick();
  h.render();
  await tick();
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_audio_start")
    .map(({ args }) => [args.phoneAudio, args.secondaryOnly]),
  [[false, false], [true, false], [false, true], [true, false]]);
  h.unmount();
});

test("reopening the Android tab cancels a pending secondary check", async () => {
  let resolveCheck;
  const h = harness({ controlledTimeouts: true, hasSecondary: () => new Promise(resolve => { resolveCheck = resolve; }) });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render(false, "left", undefined, false);
  h.render();
  resolveCheck(false);
  await tick();
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  h.unmount();
});

test("recent apps distinguish a phone-screen launch and clear a closed window's notice", async () => {
  const app = { package: "com.example.video", user_id: 0, name: "Example" };
  let windows = [];
  let result = "phone_screen";
  const h = harness({ recentAppsInvoke: async (command) => {
    if (command === "android_recent_apps") return [app];
    if (command === "android_app_windows") return windows;
    assert.equal(command, "android_open_recent_app");
    if (result === "app_window") windows = [app];
    return result;
  } });
  let openWindowCalls = 0;
  const open = () => h.renderRecentApps({ onOpenWindow: () => { openWindowCalls++; } })
    .find(node => node.type === "button" && node.children.includes("打开副屏")).props.onClick();
  const hasText = text => h.renderRecentApps().some(node => node.children.includes(text));
  h.renderRecentApps();
  await tick();
  assert.equal(h.renderRecentApps().some(node => node.type === "summary" && node.children.includes("副屏控制快捷键")), false);
  await open();
  await tick();
  assert.equal(hasText("已在手机主屏打开。"), true);
  assert.equal(hasText("1 个应用 · 0 个副屏"), true);

  result = "app_window";
  await open();
  await tick();
  assert.equal(hasText("副屏窗口已打开"), true);
  assert.equal(hasText("1 个应用 · 1 个副屏"), true);
  assert.equal(openWindowCalls, 2);
  windows = [];
  h.poll();
  await tick();
  assert.equal(hasText("副屏窗口已打开"), false);
  assert.equal(hasText("1 个应用 · 0 个副屏"), true);

  result = "blocked";
  await open();
  await tick();
  assert.equal(hasText("该应用受Android安全窗口保护（FLAG_SECURE）限制。"), true);
  assert.equal(hasText("打开副屏"), false);
  assert.equal(hasText("1 个应用 · 0 个副屏"), true);
  h.unmount();
});

test("recent apps share the selected device and size limit with the main mirror", async () => {
  const h = harness();
  const recentPanel = tree => tree.find(node => node.type === "AndroidRecentApps");
  h.render();
  await tick();
  h.render().find(node => node.props["aria-label"] === "最近任务投屏").props.onClick();
  assert.equal(recentPanel(h.render()).props.serial, "phone");
  assert.equal(recentPanel(h.render()).props.deviceReady, true);
  assert.equal(recentPanel(h.render()).props.maxSize, 1080);
  h.render().find(node => node.props["aria-label"] === "投屏最长边像素").props.onChange({ target: { value: "1440" } });
  assert.equal(recentPanel(h.render()).props.maxSize, 1440);
  connect(h.render());
  await tick();
  assert.equal(recentPanel(h.render()).props.deviceReady, true);
  assert.equal(h.calls.find(call => call.command === "mirror_start").args.maxSize, 1440);
  h.render().find(node => node.props["aria-label"] === "应用管理").props.onClick();
  const switched = h.render();
  assert.equal(recentPanel(switched).props.visible, false);
  assert.equal(switched.find(node => node.type === "AndroidAppManager").props.visible, true);
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  h.unmount();
});

test("Android settings follow the mirror device list and selection until the tab closes", async () => {
  const devices = [
    { serial: "phone", status: "device", model: "Phone" },
    { serial: "other", status: "device", model: "Other" },
  ];
  const h = harness({ discover: () => [...devices] });
  const settingsDevice = () => h.renderSettings().find(node => node.props.id === "android-alert-device");
  const mirrorDevice = tree => tree.find(node => node.props["aria-label"] === "Android 设备");
  h.workspaceState.leftTabs = [];
  assert.equal(settingsDevice().props.disabled, false);
  await tick();
  settingsDevice().props.onChange({ target: { value: "other" } });

  h.workspaceState.rightTabs = [h.mirrorTab];
  h.render(true, "right");
  await tick();
  assert.equal(mirrorDevice(h.render(true, "right")).props.value, "other");
  assert.equal(settingsDevice().props.disabled, true);
  assert.equal(h.renderSettings().find(node => node.children.includes("刷新设备")).props.disabled, true);
  settingsDevice().props.onChange({ target: { value: "phone" } });
  assert.equal(settingsDevice().props.value, "other");

  mirrorDevice(h.render(true, "right")).props.onChange({ target: { value: "phone" } });
  assert.equal(settingsDevice().props.value, "phone");
  devices.shift();
  devices.push({ serial: "new", status: "unauthorized", model: "New" });
  h.render(true, "right").find(node => node.props["aria-label"] === "刷新设备").props.onClick();
  await tick();
  h.render(false, "right");
  assert.equal(settingsDevice().props.disabled, true);
  assert.equal(settingsDevice().props.value, "");
  assert.equal(h.audioState.deviceSerial, "phone");
  assert.equal(flatten(settingsDevice()).find(node => node.props.value === "new").props.disabled, true);

  h.workspaceState.rightTabs = [];
  assert.equal(settingsDevice().props.disabled, false);
  assert.equal(settingsDevice().props.value, "");
  await tick();
  h.unmount();
});

async function swipeHarness(fullscreen = true, secondary) {
  const pending = [];
  const h = harness({ controlledTimeouts: true, runGesture: () => new Promise(resolve => pending.push(resolve)) });
  h.gestures = () => h.calls.filter(call => call.command === "mirror_run_gesture").map(call => call.args);
  h.cancellations = () => h.calls.filter(call => call.command === "mirror_cancel_gesture").map(call => call.args);
  h.finishGesture = async (outcome = "completed") => {
    assert.equal(pending.length, 1);
    pending.shift()(outcome);
    await tick();
  };
  const render = h.render;
  h.render = (active = true, pane = "left") => render(active, pane, secondary);
  h.render(); await tick();
  if (!secondary) { connect(h.render()); await tick(); }
  h.decoders[0].options.output({ displayWidth: 1080, displayHeight: 1920, close() {} });
  if (fullscreen) h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
  h.render(); await tick();
  h.touches = () => h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 2);
  h.press = (key, extra = {}) => {
    const event = { key, target: h.canvas, nativeEvent: {}, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
    h.render().find(node => node.props.onKeyDownCapture).props.onKeyDownCapture(event);
    return event;
  };
  return h;
}

for (const fullscreen of [false, true]) test(`${fullscreen ? "fullscreen" : "windowed"} wheel swipes use the pointer on the canvas and the default center in the margins`, async () => {
  const h = await swipeHarness(fullscreen);
  try {
    assert.equal(h.wheel(80, { target: h.canvas, clientX: 145 }), true);
    await tick();
    assert.deepEqual(h.gestures().map(({ gesture, center }) => ({ gesture, center })), [
      { gesture: "up", center: { x: 0.25, y: 0.25 } },
    ]);
    await h.finishGesture();
    assert.equal(h.wheel(-80), true);
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up", "down"]);
    assert.equal(h.gestures()[1].center, undefined);
    await h.finishGesture();
  } finally { h.unmount(); await tick(); }
});

test("wheel events over controls or with zoom modifiers stay unhandled", async () => {
  const h = await swipeHarness(false);
  try {
    assert.equal(h.wheel(80, { target: new MirrorElement() }), false);
    assert.equal(h.wheel(80, { ctrlKey: true }), false);
    assert.equal(h.wheel(80, { target: h.canvas, metaKey: true }), false);
    await tick();
    assert.deepEqual(h.gestures(), []);
  } finally { h.unmount(); await tick(); }
});

test("wheel deltas accumulate across units and reset after idle", async () => {
  const h = await swipeHarness(false);
  try {
    h.wheel(79);
    await h.runTimeouts(120);
    h.wheel(4, { deltaMode: 1 });
    await tick();
    assert.deepEqual(h.gestures(), []);
    h.wheel(16);
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up"]);
    await h.finishGesture();
  } finally { h.unmount(); await tick(); }
});

test("wheel swipes run one at a time and discard the remaining steps after idle", async () => {
  const h = await swipeHarness(false);
  try {
    h.wheel(1, { deltaMode: 2 });
    await tick();
    assert.equal(h.gestures().length, 1);
    await h.finishGesture();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up", "up"]);
    await h.runTimeouts(120);
    await h.finishGesture();
    assert.equal(h.gestures().length, 2);
  } finally { h.unmount(); await tick(); }
});

test("wheel deltas below the threshold do not carry over when the document is hidden", async () => {
  const h = await swipeHarness(false);
  try {
    h.wheel(79);
    h.visibility(true);
    h.visibility(false);
    h.wheel(1);
    await tick();
    assert.deepEqual(h.gestures(), []);
  } finally { h.unmount(); await tick(); }
});

for (const reason of ["inactive", "disconnect"]) test(`wheel swipes drop queued input on ${reason}`, async () => {
  const h = await swipeHarness(false);
  try {
    h.wheel(160);
    await tick();
    assert.equal(h.gestures().length, 1);
    const [{ id, gestureId }] = h.gestures();
    if (reason === "inactive") h.render(false);
    else h.render().find(node => node.props["aria-label"] === "断开").props.onClick();
    await tick();
    if (reason === "disconnect") h.render();
    assert.equal(h.wheel(80), false);
    assert.deepEqual(h.cancellations(), [{ id, gestureId }]);
    if (reason === "inactive") h.render();
    await h.finishGesture();
    assert.equal(h.gestures().length, 1);
  } finally { h.unmount(); await tick(); }
});

test("重连后清除旧滚轮余量，单次滚动只触发新会话的一次手势", async () => {
  const h = await swipeHarness(false);
  try {
    h.wheel(79);
    h.render().find(node => node.props["aria-label"] === "断开").props.onClick();
    await tick();
    h.render();
    await tick();
    connect(h.render());
    await tick();
    h.decoders.at(-1).options.output({ displayWidth: 1080, displayHeight: 1920, close() {} });
    h.render();
    h.wheel(1);
    await tick();
    assert.deepEqual(h.gestures(), []);
    h.wheel(79);
    await tick();
    const sessions = h.calls.filter(call => call.command === "mirror_start");
    assert.equal(sessions.length, 2);
    assert.equal(h.gestures()[0].id, sessions[1].args.id);
    await h.finishGesture();
    assert.equal(h.gestures().length, 1);
  } finally { h.unmount(); await tick(); }
});

test("secondary back disables on the initial page and after restoring the app", async () => {
  const h = await swipeHarness(false, { serial: "secondary-phone", maxSize: 720 });
  try {
    const back = () => h.render().find(node => node.props["aria-label"] === "返回").props;
    const clickScreen = () => {
      const canvas = h.render().find(node => node.type === "canvas");
      const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
      const pointer = { pointerId: 1, button: 0, clientX: 100, clientY: 400, currentTarget: target, preventDefault() {} };
      canvas.props.onPointerDown(pointer);
      canvas.props.onPointerUp(pointer);
    };
    const drawPage = async (tone, detail = false) => {
      h.decoders[0].options.output({ displayWidth: 1080, displayHeight: 1920, tone, detail, close() {} });
      await h.runTimeouts(120);
    };
    assert.equal(back().disabled, true);
    h.press("Escape");
    await tick();
    assert.equal(h.calls.some(call => call.command === "mirror_control" && call.args.data[5] === 4), false);
    clickScreen();
    assert.equal(back().disabled, true);
    await h.runTimeouts(1500);
    await drawPage(120);
    assert.equal(back().disabled, true);
    clickScreen();
    await drawPage(120, true);
    assert.equal(back().disabled, false);
    const clickBack = back().onClick;
    clickBack();
    clickBack();
    assert.equal(back().disabled, true);
    await tick();
    assert.equal(back().disabled, true);
    const mirrorStart = h.calls.find(call => call.command === "mirror_start");
    assert.deepEqual(h.calls.filter(call => call.command === "android_restore_app_window").map(call => call.args), [{ id: mirrorStart.args.id }]);
    h.press("Escape");
    await tick();
    assert.equal(h.calls.filter(call => call.command === "mirror_control" && call.args.data[5] === 4).length, 2);

    await drawPage(0);
    clickScreen();
    await drawPage(0, true);
    assert.equal(back().disabled, false);
    await drawPage(0);
    assert.equal(back().disabled, true);
    h.press("Escape");
    await tick();
    assert.equal(h.calls.filter(call => call.command === "mirror_control" && call.args.data[5] === 4).length, 2);

    h.setSecondaryPageChanged(true);
    h.poll(); await tick();
    assert.equal(back().disabled, false);
    h.setSecondaryPageChanged(false);
    h.poll(); await tick();
    assert.equal(back().disabled, true);
    h.setKeyboardVisible(true);
    h.poll(); await tick();
    assert.equal(back().disabled, false);
  } finally { h.unmount(); await tick(); }
});

test("the F11 exit request restores the underlying editor fullscreen after mirroring", async () => {
  const h = harness({ initiallyFullscreen: true, controlledTimeouts: true });
  h.render();
  await tick();
  connect(h.render());
  await tick();
  h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
  assert.ok(h.render().some(node => node.props["data-mirror-fullscreen"] === "true"));

  const exit = h.requestMirrorFullscreenExit();
  assert.ok(exit instanceof Promise);
  await exit;
  assert.equal(h.host.fullscreen, true);
  assert.ok(!h.render().some(node => node.props["data-mirror-fullscreen"] === "true"));
  assert.equal(h.requestMirrorFullscreenExit(), undefined);
});

test("global Tab navigation leaves mirror focus intact so fullscreen shortcuts keep working", async () => {
  let queries = 0, focused = 0;
  class Element {
    constructor(props) { this.props = props; }
    closest(selector) {
      return this.props["data-android-mirror-input"] === "true"
        && selector.includes('[data-android-mirror-input="true"]') ? this : null;
    }
  }
  class HTMLInputElement extends Element {
    type = "text";
    matches(selector) { return selector === "input"; }
    getClientRects() { return [{}]; }
    focus() { focused++; }
  }
  const field = new HTMLInputElement({});
  const document = {
    activeElement: null,
    addEventListener() {},
    querySelectorAll() {
      queries++;
      return [field];
    },
  };
  let navigate;
  const context = {
    Element, HTMLElement: Element, HTMLInputElement, HTMLTextAreaElement: class extends Element {}, document,
    window: { addEventListener(type, listener) { if (type === "keydown") navigate = listener; } },
    exports: {},
  };
  const source = readFileSync(new URL("../src/utils/focusPolicy.ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  context.exports.installFocusPolicy();
  const h = await swipeHarness();
  try {
    const canvas = h.render().find(node => node.type === "canvas");
    const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
    const pointer = { pointerId: 1, button: 0, clientX: 540, clientY: 960, currentTarget: target, preventDefault() {} };
    canvas.props.onPointerDown(pointer); canvas.props.onPointerUp(pointer); await tick();
    const input = h.render().find(node => node.type === "input");
    for (const node of [canvas, input]) {
      for (const shiftKey of [false, true]) {
        const event = { key: "Tab", shiftKey, target: new Element(node.props), nativeEvent: {}, currentTarget: { value: "" }, preventDefault() { this.prevented = true; }, stopPropagation() {} };
        navigate(event);
        assert.equal(event.prevented, undefined);
        node.props.onKeyDown(event);
        assert.equal(event.prevented, true);
      }
    }
    await tick();
    assert.equal(queries, 0);
    assert.equal(focused, 0);
    const tabKeys = h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 0);
    assert.equal(tabKeys.length, 8);
    assert.ok(tabKeys.every(call => new DataView(Uint8Array.from(call.args.data).buffer).getUint32(2) === 61));
    h.calls.length = 0;
    assert.equal(h.press("ArrowUp").prevented, true);
    await tick();
    assert.equal(h.gestures()[0]?.gesture, "up");
    navigate({ key: "Tab", target: new Element({}), preventDefault() {} });
    assert.equal(focused, 1);
  } finally { h.unmount(); await tick(); }
});

for (const fullscreen of [false, true]) test(`${fullscreen ? "fullscreen" : "windowed"} shortcuts preserve button keyboard activation`, async () => {
  const h = await swipeHarness(fullscreen);
  try {
    const target = new MirrorElement(selector => selector.includes("button") ? {} : null);
    assert.equal(h.press(" ", { target }).prevented, undefined);
    await tick();
    assert.equal(h.touches().length, 0);
    assert.equal(h.press("Escape", { target }).prevented, fullscreen ? true : undefined);
    await tick();
    assert.equal(h.host.fullscreen, false);
  } finally { h.unmount(); await tick(); }
});

for (const fullscreen of [false, true]) test((fullscreen ? "fullscreen" : "windowed") + " arrows dispatch gestures serially and retain the latest pending direction", async () => {
  const h = await swipeHarness(fullscreen);
  try {
    assert.equal(h.press("ArrowUp", { repeat: true }).prevented, true);
    await tick();
    assert.deepEqual(h.gestures(), []);
    assert.equal(h.press("ArrowUp").stopped, true);
    await tick();
    const [{ id, gestureId }] = h.gestures();
    assert.deepEqual(h.gestures(), [{ id, gestureId, gesture: "up", width: 1080, height: 1920, center: undefined }]);
    assert.equal(id, h.calls.find(call => call.command === "mirror_start").args.id);
    assert.ok(gestureId > 0);

    h.press("ArrowDown");
    h.press("ArrowLeft");
    h.press("ArrowRight", { repeat: true });
    h.render().find(node => node.type === "canvas").props.onPointerDown({});
    await tick();
    assert.equal(h.gestures().length, 1);
    await h.finishGesture();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up", "left"]);
    assert.ok(h.gestures()[1].gestureId > gestureId);
    await h.finishGesture();

    h.press("ArrowRight");
    await tick();
    await h.finishGesture();
    h.press("ArrowDown");
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up", "left", "right", "down"]);
    assert.equal(h.touches().length, 0);
    assert.equal(h.calls.some(call => call.command === "mirror_control" && call.args.data[0] === 0), false);
    await h.runTimeouts(3000);
    assert.equal(h.render().some(node => node.children.includes("方向键滑动 · 空格单击，连按两次双击 · Esc 退出")), false);
  } finally { h.unmount(); await tick(); }
});

test("a swipe without movement keeps the mirror connected and allows the queued gesture", async () => {
  const h = await swipeHarness(false);
  try {
    h.press("ArrowRight");
    await tick();
    h.press("ArrowDown");
    await h.finishGesture("noMovement");
    assert.deepEqual(h.gestures().map(call => call.gesture), ["right", "down"]);
    await h.finishGesture();
    assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  } finally { h.unmount(); await tick(); }
});

test("a short right click sends Android Back once on release", async () => {
  const h = await swipeHarness(false);
  try {
    const { props } = h.render().find(node => node.type === "canvas");
    const pointer = { pointerId: 1, button: 2, clientX: 145, clientY: 260, currentTarget: h.canvas, preventDefault() {} };
    const mainBackCalls = () => h.calls.filter(call => call.command === "mirror_main_back");
    props.onPointerDown(pointer);
    await tick();
    assert.equal(mainBackCalls().length, 0);
    props.onPointerUp(pointer);
    await tick();
    assert.equal(mainBackCalls().length, 1);
    assert.deepEqual(mainBackCalls()[0].args, { id: h.calls.find(call => call.command === "mirror_start").args.id });
    assert.deepEqual(h.gestures(), []);
  } finally { h.unmount(); await tick(); }
});

for (const button of [0, 2]) test(`a ${button === 0 ? "swipe-mode" : "right-button"} drag dispatches a swipe from the pointer down position`, async () => {
  const h = await swipeHarness(false);
  try {
    if (button === 2) h.render().find(node => node.props["aria-label"] === "滑动模式").props.onClick();
    const { props } = h.render().find(node => node.type === "canvas");
    const pointer = { pointerId: 1, button, clientX: 145, clientY: 260, currentTarget: h.canvas, preventDefault() {} };
    props.onPointerDown(pointer);
    props.onPointerMove({ ...pointer, clientX: 190 });
    await tick();
    assert.deepEqual(h.gestures(), []);
    props.onPointerUp({ ...pointer, clientX: 195 });
    await tick();
    assert.deepEqual(h.gestures().map(({ gesture, center, start }) => ({ gesture, center, start })), [
      { gesture: "right", center: undefined, start: { x: 0.25, y: 0.25 } },
    ]);
    assert.equal(h.calls.some(call => call.command === "mirror_control" && call.args.data[0] === 0), false);
    await h.finishGesture();
  } finally { h.unmount(); await tick(); }
});

test("swipe mode holds the original contact through jitter and releases it only once", async () => {
  const h = await swipeHarness(false);
  try {
    const { props } = h.render().find(node => node.type === "canvas");
    const pointer = { pointerId: 1, button: 0, clientX: 145, clientY: 260, currentTarget: h.canvas, preventDefault() {} };
    const actions = () => h.touches().map(call => call.args.data[1]);
    props.onPointerDown(pointer);
    props.onPointerMove({ ...pointer, clientX: 194 });
    await h.runTimeouts(300);
    assert.deepEqual(actions(), [0]);
    props.onPointerUp({ ...pointer, clientX: 205 });
    await tick();
    assert.deepEqual(actions(), [0, 1]);
    props.onPointerDown(pointer);
    props.onPointerCancel(pointer);
    await h.runTimeouts(500);
    assert.deepEqual(actions(), [0, 1]);
    props.onPointerDown(pointer);
    props.onPointerUp({ ...pointer, clientX: 194 });
    await tick();
    assert.deepEqual(actions(), [0, 1, 0, 1]);
    assert.deepEqual(h.gestures(), []);
  } finally { h.unmount(); await tick(); }
});

test("the main mirror and each secondary window switch swipe mode independently", async () => {
  const main = harness();
  const first = harness();
  const second = harness();
  const target = { serial: "phone", maxSize: 720 };
  const swipe = tree => tree.find(node => node.props["aria-label"] === "滑动模式").props;
  const mainSwipe = () => swipe(main.render());
  const firstSwipe = () => swipe(first.render(true, "left", target));
  const secondSwipe = () => swipe(second.render(true, "left", target));
  try {
    main.render(); await tick(); connect(main.render());
    assert.equal(firstSwipe().disabled, true);
    assert.equal(secondSwipe().disabled, true);
    await tick();

    assert.equal(firstSwipe().disabled, false);
    assert.equal(secondSwipe().disabled, false);
    const modes = () => [mainSwipe(), firstSwipe(), secondSwipe()].map(button => button["aria-pressed"]);
    assert.deepEqual(modes(), [true, true, true]);
    firstSwipe().onClick();
    assert.deepEqual(modes(), [true, false, true]);
    mainSwipe().onClick();
    assert.deepEqual(modes(), [false, false, true]);
    secondSwipe().onClick();
    firstSwipe().onClick();
    assert.deepEqual(modes(), [false, true, false]);
  } finally {
    main.unmount(); first.unmount(); second.unmount(); await tick();
  }
});

test("dragging flushes the latest pointer movement before release without opening the IME", async () => {
  const h = await swipeHarness(false);
  try {
    h.render().find(node => node.props["aria-label"] === "滑动模式").props.onClick();
    const canvas = h.render().find(node => node.type === "canvas");
    const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
    h.canvas.width = target.width;
    h.canvas.height = target.height;
    const pointer = { pointerId: 1, button: 0, clientX: 100, clientY: 400, currentTarget: target, preventDefault() {} };
    canvas.props.onPointerDown(pointer);
    await tick();
    canvas.props.onPointerCancel({ ...pointer, pointerId: 2 });
    canvas.props.onPointerMove({ ...pointer, clientX: 130, clientY: 410 });
    await tick();
    canvas.props.onPointerUp({ ...pointer, clientX: 133, clientY: 414 });
    await tick();
    const packets = h.touches().map(call => new DataView(Uint8Array.from(call.args.data).buffer));
    assert.deepEqual(packets.map(view => [view.getUint8(1), view.getUint32(10), view.getUint32(14)]), [
      [0, 100, 400], [2, 130, 410], [1, 133, 414],
    ]);
    assert.equal(h.render().some(node => node.type === "input"), false);
  } finally { h.unmount(); await tick(); }
});

for (const secondary of [undefined, { serial: "secondary-phone", maxSize: 720 }]) test(`${secondary ? "secondary" : "main"} mirror commits IME and paste once while ASCII uses text injection`, async () => {
  const h = await swipeHarness(false, secondary);
  try {
    const canvas = h.render().find(node => node.type === "canvas");
    const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
    h.canvas.width = target.width;
    h.canvas.height = target.height;
    const pointer = { pointerId: 1, button: 0, clientX: 100, clientY: 400, currentTarget: target, preventDefault() {} };
    canvas.props.onPointerDown(pointer);
    canvas.props.onPointerUp(pointer);
    const { props } = h.render().find(node => node.type === "input");
    const input = { value: "" };
    const inputText = data => props.onInput({ currentTarget: input, nativeEvent: { inputType: "insertText", data } });
    inputText("a");
    props.onCompositionStart({ currentTarget: input });
    props.onCompositionEnd({ currentTarget: input, data: "中文" });
    inputText("中文");
    const longAscii = "x".repeat(301);
    inputText(longAscii);
    const pasted = "甲🙂\r\n乙\t ";
    props.onPaste({ clipboardData: { getData: () => pasted }, preventDefault() {} });
    await tick();
    const packets = h.calls.filter(call => call.command === "mirror_control" && [1, 9].includes(call.args.data[0]));
    if (secondary) {
      const start = h.calls.find(call => call.command === "mirror_start");
      assert.equal(start.args.serial, secondary.serial);
      assert.equal(start.args.maxSize, secondary.maxSize);
      assert.ok(packets.every(call => call.args.id === start.args.id));
      assert.equal(h.calls.some(call => call.command === "mirror_audio_start"
        || (call.command === "mirror_control" && call.args.data[0] === 10)), false);
    }
    assert.deepEqual(packets.map(({ args: { data } }) => {
      const clipboard = data[0] === 9;
      if (clipboard) assert.equal(data[9], 1);
      return [data[0], Buffer.from(data.slice(clipboard ? 14 : 5)).toString("utf8")];
    }), [[1, "a"], [9, "中文"], [9, longAscii], [9, pasted]]);
  } finally { h.unmount(); await tick(); }
});

for (const fullscreen of [false, true]) test(`${fullscreen ? "fullscreen" : "windowed"} swipes work from the empty IME input but preserve composing, editable and modified keys`, async () => {
  const h = await swipeHarness(fullscreen);
  try {
    const canvas = h.render().find(node => node.type === "canvas");
    const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
    h.canvas.width = target.width;
    h.canvas.height = target.height;
    const pointer = { pointerId: 1, button: 0, clientX: 540, clientY: 960, currentTarget: target, preventDefault() {} };
    canvas.props.onPointerDown(pointer);
    canvas.props.onPointerUp(pointer); await h.runTimeouts(0);
    assert.deepEqual(h.gestures(), []);
    const inputNode = h.render().find(node => node.type === "input");
    const input = Object.assign(new MirrorElement(() => ({})), { value: "" });
    inputNode.props.ref.current = input;
    for (const extra of [{ nativeEvent: { isComposing: true } }, { nativeEvent: { keyCode: 229 } }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true }]) {
      assert.equal(h.press("ArrowUp", extra).prevented, undefined);
    }
    assert.equal(h.press("ArrowUp", { target: new MirrorElement(() => ({})) }).prevented, undefined);
    inputNode.props.onCompositionStart({ currentTarget: input });
    assert.equal(h.press("ArrowUp", { target: input }).prevented, undefined);
    inputNode.props.onCompositionEnd({ currentTarget: input, data: "" });
    input.value = "pending";
    assert.equal(h.press("ArrowUp", { target: input }).prevented, undefined);
    input.value = "";
    await tick();
    assert.deepEqual(h.gestures(), []);
    assert.equal(h.press("ArrowUp", { target: input }).prevented, true);
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["up"]);
  } finally { h.unmount(); await tick(); }
});

for (const fullscreen of [false, true]) test(`${fullscreen ? "fullscreen" : "windowed"} gesture cancellation sends the matching ID and drops pending input`, async () => {
  const reasons = [...(fullscreen ? ["escape"] : []), "blur", "hidden", "inactive", "rotation", "disconnect", "unmount"];
  for (const [key, reason] of ["ArrowUp", " "].flatMap(key => reasons.map(reason => [key, reason]))) {
    const h = await swipeHarness(fullscreen);
    h.press(key);
    await tick();
    const [{ id, gestureId, gesture }] = h.gestures();
    assert.equal(gesture, key === " " ? "tap" : "up");
    h.press(key === " " ? " " : "ArrowDown");
    if (reason === "escape") h.press("Escape");
    if (reason === "blur") h.blur();
    if (reason === "hidden") h.visibility(true);
    if (reason === "inactive") h.render(false);
    if (reason === "rotation") {
      h.decoders[0].options.output({ displayWidth: 1920, displayHeight: 1080, close() {} });
      h.render();
    }
    if (reason === "disconnect") h.render().find(node => node.props["aria-label"] === "断开").props.onClick();
    if (reason === "unmount") h.unmount();
    await tick();
    assert.deepEqual(h.cancellations(), [{ id, gestureId }], reason);
    await h.finishGesture();
    await h.runTimeouts(1000);
    assert.equal(h.gestures().length, 1, reason);
    if (reason === "escape") assert.equal(h.press("ArrowDown").prevented, true);
    if (reason === "blur") assert.equal(h.press("ArrowDown").prevented, undefined);
    if (reason === "disconnect") {
      connect(h.render()); await tick();
      await h.runTimeouts(1000);
      assert.equal(h.gestures().length, 1);
    }
    if (reason !== "unmount") h.unmount();
    await tick();
  }
});

for (const fullscreen of [false, true]) test((fullscreen ? "fullscreen" : "windowed") + " queues space taps and ignores held keys", async () => {
  const h = await swipeHarness(fullscreen);
  try {
    h.press(" ", { repeat: true });
    await tick();
    assert.deepEqual(h.gestures(), []);

    const canvas = h.render().find(node => node.type === "canvas");
    const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }) };
    const pointer = { pointerId: 1, button: 0, clientX: 540, clientY: 960, currentTarget: target, preventDefault() {} };
    canvas.props.onPointerDown(pointer); canvas.props.onPointerUp(pointer); await tick();
    h.calls.length = 0;
    const input = Object.assign(new MirrorElement(() => ({})), { value: "", focus() {} });
    h.render().find(node => node.type === "input").props.ref.current = input;
    assert.equal(h.press(" ", { target: input }).prevented, true);
    h.press(" ");
    h.press(" ", { repeat: true });
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["tap"]);
    await h.finishGesture();
    await h.runTimeouts(39);
    assert.equal(h.gestures().length, 1);
    await h.runTimeouts(1);
    assert.equal(h.gestures().length, 2);
    const [first, second] = h.gestures();
    assert.deepEqual(second, first);
    await h.finishGesture();
    await h.runTimeouts(1000);
    assert.equal(h.gestures().length, 2);

    h.press("ArrowUp");
    h.press(" ");
    await tick();
    await h.finishGesture();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["tap", "tap", "up"]);
    assert.equal(h.touches().length, 0);
    assert.equal(h.calls.some(call => call.command === "mirror_control" && [0, 1, 9].includes(call.args.data[0])), false);
  } finally { h.unmount(); await tick(); }
});

test("visible Android keyboard receives space and arrow keys instead of mirror gestures", async () => {
  const h = await swipeHarness();
  try {
    h.setKeyboardVisible(true);
    h.poll(); await tick(); await tick();
    for (const [pressed, code] of [[" ", 62], ["ArrowUp", 19], ["ArrowDown", 20], ["ArrowLeft", 21], ["ArrowRight", 22]]) {
      const event = h.press(pressed);
      assert.equal(event.prevented, true);
      await tick();
      const messages = h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 0);
      const latest = new DataView(Uint8Array.from(messages.at(-1).args.data).buffer);
      assert.equal(latest.getUint32(2), code);
    }
    h.press("ArrowLeft", { repeat: true }); await tick();
    const repeated = h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 0);
    assert.equal(new DataView(Uint8Array.from(repeated.at(-1).args.data).buffer).getUint32(2), 21);
    assert.equal(h.touches().length, 0);
  } finally { h.unmount(); await tick(); }
});

test("space preserves text input, works after exiting fullscreen, and cancellation between queued taps sends no extra touch", async () => {
  const h = await swipeHarness();
  try {
    for (const extra of [{ nativeEvent: { isComposing: true } }, { ctrlKey: true }, { shiftKey: true }, { target: new MirrorElement(() => ({})) }]) {
      assert.equal(h.press(" ", extra).prevented, undefined);
    }
    h.press(" "); h.press(" "); await tick();
    await h.finishGesture();
    h.blur(); await h.runTimeouts(1000);
    const [{ id, gestureId }] = h.gestures();
    assert.deepEqual(h.cancellations(), [{ id, gestureId }]);
    assert.equal(h.gestures().length, 1);
    h.document.focused = true;
    h.press("Escape");
    assert.equal(h.press(" ").prevented, true);
    await tick();
    assert.deepEqual(h.gestures().map(call => call.gesture), ["tap", "tap"]);
    assert.ok(h.gestures()[1].gestureId > gestureId);
  } finally { h.unmount(); await tick(); }
});

test("audio close waits for context shutdown and repeated cleanup stops sources only once", async () => {
  let releaseClose, closeCalls = 0, stopCalls = 0, disconnectCalls = 0;
  const closed = new Promise(resolve => { releaseClose = resolve; });
  const contexts = [];
  class AudioContext {
    state = "running"; currentTime = 0; sampleRate = 48000;
    constructor() { contexts.push(this); }
    createBuffer(channels, frames, rate) { return { duration: frames / rate, getChannelData: () => new Float32Array(frames) }; }
    createBufferSource() { return { connect() {}, start() {}, stop() { stopCalls++; }, disconnect() { disconnectCalls++; } }; }
    close() { closeCalls++; return closed.then(() => { this.state = "closed"; }); }
  }
  const MirrorAudio = new Function("AudioContext", "console", `${compile("../src/components/editor/android/mirrorAudio.ts")}\nreturn MirrorAudio;`)(AudioContext, { info() {}, warn() {} });
  const audio = new MirrorAudio("test-session");
  const packet = new ArrayBuffer(16);
  new DataView(packet).setUint32(8, 4);
  audio.play(packet);
  const first = audio.close();
  assert.equal(audio.close(), first);
  let finished = false;
  first.then(() => { finished = true; });
  await tick();
  assert.equal(finished, false);
  assert.equal(stopCalls, 1);
  assert.equal(disconnectCalls, 1);
  assert.equal(closeCalls, 1);
  releaseClose(); await first;
  assert.equal(contexts[0].state, "closed");
  assert.equal(contexts[0].onstatechange, null);
});

test("USB devices can switch to their discovered Wi-Fi address without manual input", async () => {
  const usb = { serial: "phone", status: "device", model: "Phone" };
  const wifi = { ...usb, serial: "192.168.1.20:5555" };
  const h = harness({ discover: () => h.calls.some(call => call.command === "mirror_connect_wifi") ? [usb, wifi] : [usb] });
  h.render(); await tick();
  const button = h.render().find(node => node.type === "button" && node.props["aria-label"] === "切换到 Wi-Fi");
  assert.ok(button);
  await button.props.onClick(); await tick();
  assert.deepEqual(h.calls.find(call => call.command === "mirror_connect_wifi").args, { serial: "phone" });
  const deviceSelect = h.render().find(node => node.props["aria-label"] === "Android 设备");
  assert.equal(deviceSelect.props.value, wifi.serial);
  const options = flatten(deviceSelect.children);
  assert.equal(options.find(option => option.props.value === usb.serial).children[0], `USB · Phone · ${usb.serial}`);
  assert.equal(options.find(option => option.props.value === wifi.serial).children[0], `Wi-Fi · Phone · ${wifi.serial}`);
  assert.equal(h.render().find(node => node.type === "DropdownMenu.Trigger").children[0].type, "Wifi");
  const settingsDevice = h.renderSettings().find(node => node.props.id === "android-alert-device");
  assert.equal(settingsDevice.props.value, wifi.serial);

  deviceSelect.props.onChange({ target: { value: usb.serial } });
  h.render().find(node => node.props["aria-label"] === "刷新设备").props.onClick();
  await tick();
  const tree = h.render();
  assert.equal(tree.find(node => node.type === "DropdownMenu.Trigger").children[0].type, "Usb");
  assert.equal(tree.find(node => node.props["aria-label"] === "Android 设备").props.value, usb.serial);
  connect(tree);
  await tick();
  assert.equal(h.calls.find(call => call.command === "mirror_start").args.serial, usb.serial);
  h.unmount();
});

test("Wi-Fi switching waits for the selected phone's Wi-Fi transport", async () => {
  const usb = { serial: "phone", physical_serial: "phone", status: "device", model: "Phone" };
  const wifi = { ...usb, serial: "192.168.1.20:5555" };
  let devices = [usb];
  const h = harness({ discover: () => devices });
  h.render(); await tick();

  const switching = h.render().find(node => node.props["aria-label"] === "切换到 Wi-Fi").props.onClick();
  await tick();
  assert.equal(h.audioState.deviceSerial, usb.serial);
  assert.equal(h.render().find(node => node.props["aria-label"] === "Android 设备").props.disabled, true);
  devices = [usb, wifi];
  await h.runTimeouts(250);
  await switching;
  assert.equal(h.audioState.deviceSerial, wifi.serial);
  assert.equal(h.calls.some(call => call.command === "mirror_start"), false);
  h.unmount();
});

test("opening the Android page restores a remembered Wi-Fi phone without starting scrcpy", async () => {
  const rememberedWifi = { endpoint: "192.168.1.20:5555", physicalSerial: "phone" };
  const device = { serial: rememberedWifi.endpoint, physical_serial: rememberedWifi.physicalSerial, status: "device", model: "Phone" };
  const h = harness({ rememberedWifi, discover: () => [device] });
  h.render(); await tick();
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_restore_wifi").map(call => call.args), [rememberedWifi]);
  assert.equal(h.audioState.deviceSerial, device.serial);
  assert.equal(h.calls.some(call => call.command === "mirror_start"), false);
  h.unmount();
});

test("the connection method chooses a matching device without hiding other transports", async () => {
  const usb = { serial: "phone", status: "device", model: "Phone", physical_serial: "phone" };
  const wifi = { ...usb, serial: "adb-phone-test._adb-tls-connect._tcp" };
  let devices = [usb, { ...wifi, serial: "192.168.1.21:5555", physical_serial: "other" }, wifi];
  const h = harness({ discover: () => devices });
  const trigger = () => h.render().find(node => node.type === "DropdownMenu.Trigger");
  const select = () => h.render().find(node => node.props["aria-label"] === "Android 设备");
  const choose = label => h.render().find(node => node.type === "DropdownMenu.Item" && node.children.includes(label)).props.onSelect();
  h.render(); await tick();
  assert.equal(trigger().children[0].type, "Usb");
  assert.deepEqual(flatten(select().children).map(option => option.props.value), ["", usb.serial, devices[1].serial, wifi.serial]);

  choose("Wi-Fi 连接");
  assert.equal(trigger().children[0].type, "Wifi");
  assert.equal(select().props.value, wifi.serial);
  assert.deepEqual(flatten(select().children).map(option => option.props.value), ["", usb.serial, devices[1].serial, wifi.serial]);

  devices = [usb];
  h.render().find(node => node.props["aria-label"] === "刷新设备").props.onClick();
  await tick();
  assert.equal(trigger().children[0].type, "Wifi");
  assert.equal(select().props.value, "");
  assert.equal(flatten(select().children).find(option => option.props.value === usb.serial).props.disabled, false);
  assert.equal(h.render().find(node => node.props["aria-label"] === "连接").props.disabled, true);

  choose("USB 连接");
  assert.equal(select().props.value, usb.serial);
  h.unmount();
});

test("file management works before mirroring and toggling it preserves the video session", async () => {
  const h = harness(); h.render(); await tick();
  const toggle = () => h.render().find(node => node.props["aria-label"] === "文件管理");
  assert.equal(toggle().props.disabled, false);
  toggle().props.onClick();
  assert.equal(h.render().find(node => node.type === "AndroidFileManager").props.serial, "phone");
  assert.equal(h.calls.some(call => call.command === "mirror_start"), false);
  connect(h.render()); await tick();
  const decoder = h.decoders.at(-1);
  toggle().props.onClick();
  assert.equal(h.render().find(node => node.type === "AndroidFileManager").props.visible, false);
  assert.notEqual(decoder.state, "closed");
  assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
  h.unmount();
});

test("FPS measures drawn frames over elapsed time and resets on stalls, hiding and reconnect", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  const fps = () => h.render().find(node => node.children.includes(" FPS"))?.children[0];
  const draw = () => h.decoders.at(-1).options.output({ displayWidth: 1080, displayHeight: 1920, close() {} });
  assert.equal(fps(), 0);
  for (let i = 0; i < 90; i++) draw();
  h.advance(1500); h.poll();
  assert.equal(fps(), 60);
  h.advance(1000); h.poll();
  assert.equal(fps(), 0);
  h.render(false);
  draw(); // 隐藏期间送达的帧不计入统计。
  h.render();
  draw(); h.advance(1000); h.poll();
  assert.equal(fps(), 1);
  h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
  assert.equal(fps(), undefined);
  await tick();
  connect(h.render()); await tick();
  assert.equal(fps(), 0);
  h.unmount();
});

test("idle mirror probes the device and can refresh only its video session", async () => {
  const h = harness();
  h.render(); await tick(); connect(h.render()); await tick();
  const status = () => h.render().find(node => node.props.role === "status");
  const poll = async ms => { h.advance(ms); h.poll(); await tick(); };
  const draw = () => h.decoders.at(-1).options.output({ displayWidth: 1080, displayHeight: 1920, close() {} });
  try {
    draw(); draw(); await poll(1000);
    assert.ok(status().children.includes("传输中"));
    const tree = h.render();
    const transferStatus = tree.find(node => node.props.role === "status" && node.children.includes("传输中"));
    const indicator = tree.find(node => node.children.includes(transferStatus));
    assert.ok(indicator.children.some(child => child?.children?.includes(" FPS")));
    await poll(3000); await poll(1000);
    const id = h.calls.find(call => call.command === "mirror_start").args.id;
    assert.equal(h.calls.find(call => call.command === "mirror_probe").args.id, id);
    assert.ok(status().children.includes("画面静止 · 设备在线"));

    h.render().find(node => node.type === "button" && node.props["aria-label"] === "重新获取画面").props.onClick();
    await tick();
    assert.ok(status().children.includes("正在重新获取画面"));
    const reset = h.calls.find(call => call.command === "mirror_control" && call.args.data[0] === 17);
    assert.equal(reset.args.id, id);
    assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
    draw(); await poll(1000);
    assert.ok(status().children.includes("传输中"));

    const probeCount = h.calls.filter(call => call.command === "mirror_probe").length;
    h.visibility(true); await poll(4000);
    assert.equal(h.calls.filter(call => call.command === "mirror_probe").length, probeCount);
  } finally {
    h.unmount();
  }
});

test("reconnecting at the same resolution shows the first frame and ignores frames from old sessions", async () => {
  const h = harness(); h.render(); await tick();
  const output = (decoder, width, height) => {
    let closed = false;
    decoder.options.output({ displayWidth: width, displayHeight: height, close() { closed = true; } });
    assert.equal(closed, true);
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    connect(h.render()); await tick();
    const decoder = h.decoders.at(-1);
    output(decoder, 1080, 1920);
    const canvas = h.render().find(node => node.type === "canvas");
    assert.ok(canvas.props.className.startsWith("block"));
    assert.equal(canvas.props.style.aspectRatio, "1080/1920");
    assert.equal(h.drawnFrames.length, attempt + 1);
    h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    assert.ok(h.render().find(node => node.type === "canvas").props.className.startsWith("hidden"));
    output(decoder, 720, 1280);
    assert.equal(h.drawnFrames.length, attempt + 1);
    assert.equal(h.canvas.width, 1080);
    await tick();
  }
  h.unmount();
});

test("screen power button sends one toggle per click and stays disabled while pending", async () => {
  let releaseToggle;
  const pending = new Promise(resolve => { releaseToggle = resolve; });
  const h = harness({ toggleScreenPower: () => pending });
  h.render(); await tick(); connect(h.render()); await tick();
  const toggles = () => h.calls.filter(call => call.command === "mirror_toggle_screen_power").map(call => call.args.id);
  const id = h.calls.find(call => call.command === "mirror_start").args.id;
  assert.deepEqual(toggles(), []);
  const tree = h.render();
  const button = screenPowerButton(tree);
  assert.equal(button.props.disabled, false);
  assert.equal(button.props["aria-pressed"], undefined);
  assert.equal(tree.some(node => node.props["aria-label"] === "旋转"), false);
  button.props.onClick();
  await tick();
  assert.deepEqual(toggles(), [id]);
  assert.equal(screenPowerButton(h.render()).props.disabled, true);
  releaseToggle();
  await tick();
  assert.equal(screenPowerButton(h.render()).props.disabled, false);
  screenPowerButton(h.render()).props.onClick();
  await tick();
  assert.deepEqual(toggles(), [id, id]);
  h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
  assert.equal(screenPowerButton(h.render()).props.disabled, true);
  h.unmount();
});

test("secondary screen power button follows Back and toggles power through its session", async () => {
  const h = harness();
  const secondary = { serial: "secondary-phone", maxSize: 720 };
  try {
    assert.equal(screenPowerButton(h.render(true, "left", secondary)).props.disabled, true);
    await tick();
    const tree = h.render(true, "left", secondary);
    const back = tree.find(node => node.props["aria-label"] === "返回");
    const power = screenPowerButton(tree);
    const buttons = tree.filter(node => node.type === "button");
    assert.equal(buttons[buttons.indexOf(back) + 1], power);
    assert.equal(power.props.disabled, false);
    power.props.onClick();
    await tick();
    const id = h.calls.find(call => call.command === "mirror_start").args.id;
    assert.deepEqual(h.calls.filter(call => call.command === "mirror_toggle_screen_power").map(call => call.args.id), [id]);
  } finally { h.unmount(); await tick(); }
});

test("phone speaker restarts audio only and preserves video and screen state", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  try {
    let tree = h.render();
    assert.equal(tree.some(node => node.props["aria-label"] === "手机外放"), false);
    const videoStarts = h.calls.filter(call => call.command === "mirror_start").length;
    const screenCommands = h.calls.filter(call => call.command === "mirror_control").length;
    assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").at(-1).args.phoneAudio, false);
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick(); await tick();
    tree = h.render();
    assert.equal((h.render(), h.audioState.mirrorAudioByPane.left).enabled, true);
    assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").at(-1).args.phoneAudio, true);
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick(); await tick();
    tree = h.render();
    assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").at(-1).args.phoneAudio, false);
    assert.equal(h.calls.filter(call => call.command === "mirror_start").length, videoStarts);
    assert.equal(h.calls.filter(call => call.command === "mirror_stop").length, 0);
    assert.equal(h.calls.filter(call => call.command === "mirror_control").length, screenCommands);
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick(); await tick();
    h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    await tick(); await tick();
    connect(h.render()); await tick();
    assert.equal((h.render(), h.audioState.mirrorAudioByPane.left).enabled, false);
  } finally { h.unmount(); await tick(); }
});

test("late audio shutdown from the old session cannot close replacement playback", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  try {
    const old = h.calls.find(call => call.command === "mirror_audio_start").args.channel;
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick();
    old.onmessage(new ArrayBuffer(0));
    h.calls.filter(call => call.command === "mirror_audio_start").at(-1).args.channel.onmessage(new ArrayBuffer(16));
    assert.equal(h.audioEvents.includes("close"), false);
    assert.equal(h.audioEvents.at(-1), "play");
  } finally { h.unmount(); await tick(); }
});

test("tab audio on Wi-Fi hands off exclusively to USB mirroring of the same phone", async () => {
  const h = harness({ discover: () => [
    { serial: "phone", status: "device", model: "Phone", physical_serial: "phone" },
    { serial: "192.168.1.20:5555", status: "device", model: "Phone", physical_serial: "phone" },
  ] });
  const tab = { id: "web", title: "网页音乐", browser: { url: "https://example.com/" } };
  h.audioState.labels[tab.id] = "webview";
  h.audioState.deviceSerial = "192.168.1.20:5555";
  h.render(); await tick();
  await h.startTabAudio(tab);
  h.render().find(node => node.type === "DropdownMenu.Item" && node.children.includes("USB 连接")).props.onSelect();
  connect(h.render()); await tick();
  try {
    assert.equal(h.audioState.playback.tabId, tab.id);
    assert.equal(h.audioState.playback.started, true);
    assert.equal(h.calls.some(call => call.command === "mirror_audio_start"), false);
    h.render();
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick();
    h.render();
    assert.equal(h.audioState.playback, null);
    assert.equal(h.audioState.mirrorAudioByPane.left.enabled, true);
    const audioCalls = () => h.calls.filter(call => /^(android_tab_audio|mirror_audio)_/.test(call.command));
    assert.deepEqual(audioCalls().map(call => call.command), [
      "android_tab_audio_start", "android_tab_audio_stop", "mirror_audio_start",
    ]);
    assert.equal(audioCalls()[0].args.serial, "192.168.1.20:5555");
    assert.equal(audioCalls().at(-1).args.phoneAudio, true);

    await h.startTabAudio(tab);
    h.render();
    assert.equal(h.audioState.mirrorAudioByPane.left.enabled, false);
    assert.deepEqual(audioCalls().slice(-2).map(call => call.command), [
      "mirror_audio_stop", "android_tab_audio_start",
    ]);
    assert.equal(typeof audioCalls().at(-1).args.phoneAudio.onmessage, "function");
    await h.stopTabAudio();
    assert.equal(audioCalls().at(-1).command, "mirror_audio_start");
    assert.equal(audioCalls().at(-1).args.phoneAudio, false);
  } finally { h.unmount(); await tick(); }
});

test("music speaker playback keeps audio return off across sessions", async () => {
  const h = harness();
  const tab = { id: "music", title: "音乐", browser: { url: "nexusdesk:music" } };
  h.audioState.labels[tab.id] = "music";
  const startCalls = () => h.calls.filter(call => call.command === "android_tab_audio_start");
  try {
    await h.startTabAudio(tab);
    assert.equal(startCalls()[0].args.audioReturn, false);
    startCalls()[0].args.phoneAudio.onmessage(new ArrayBuffer(16));
    assert.deepEqual(h.audioEvents, []);

    await h.stopTabAudio();
    await h.startTabAudio(tab);
    assert.equal(startCalls()[1].args.audioReturn, false);
    startCalls()[1].args.phoneAudio.onmessage(new ArrayBuffer(16));
    assert.deepEqual(h.audioEvents, []);
  } finally {
    await h.stopTabAudio();
    h.unmount();
  }
});

test("failed phone speaker switch restores audio without stopping video", async () => {
  const h = harness({ audioStart: ({ phoneAudio }) => { if (phoneAudio) throw new Error("unsupported"); } });
  h.render(); await tick(); connect(h.render()); await tick();
  try {
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick(); await tick();
    assert.deepEqual(h.calls.filter(call => call.command === "mirror_audio_start").map(call => call.args.phoneAudio), [false, true, false]);
    assert.equal(h.calls.filter(call => call.command === "mirror_start").length, 1);
    assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
    assert.equal((h.render(), h.audioState.mirrorAudioByPane.left).busy, false);
  } finally { h.unmount(); await tick(); }
});

test("a failed audio switch preserves the original and rollback errors", async () => {
  const h = harness();
  const switchError = new Error("switch failed");
  const restoreError = new Error("restore failed");
  const route = {
    deviceKey: "phone",
    mode: "phone",
    async setMode(mode) {
      this.mode = "suspended";
      throw mode === "computer" ? switchError : restoreError;
    },
  };
  const unregister = h.registerMirrorAudio(route);
  try {
    await assert.rejects(h.toggleMirrorPhoneAudio(route), error => {
      assert.deepEqual(error.errors, [switchError, restoreError]);
      assert.match(error.message, /未能恢复原音频输出/);
      return true;
    });
    assert.equal(route.mode, "suspended");
  } finally { unregister(); }
});

test("failed tab speaker routing restores the previous phone audio source", async () => {
  const h = harness({ tabAudioStart: () => {} });
  const tab = { id: "web", title: "网页音乐", browser: { url: "https://example.com/" } };
  h.audioState.labels[tab.id] = "webview";
  h.render(); await tick(); connect(h.render()); await tick();
  try {
    h.render();
    h.audioState.mirrorAudioByPane.left.toggle();
    await tick(); h.render();
    assert.equal(h.audioState.mirrorAudioByPane.left.enabled, true);
    await h.startTabAudio(tab);
    h.render();
    assert.equal(h.audioState.mirrorAudioByPane.left.enabled, false);
    assert.equal(h.audioState.playback.started, undefined);
    const start = h.calls.find(call => call.command === "android_tab_audio_start");
    start.args.events.onmessage("error:扬声器路由不可用");
    await tick(); h.render();
    assert.equal(h.audioState.playback, null);
    assert.equal(h.audioState.mirrorAudioByPane.left.enabled, true);
    assert.equal(h.calls.at(-1).args.phoneAudio, true);
  } finally { h.unmount(); await tick(); }
});

test("pending audio switch rejects duplicate clicks and cannot reconnect after disconnect", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const h = harness({ audioStart: ({ phoneAudio }) => phoneAudio ? pending : undefined });
  h.render(); await tick(); connect(h.render()); await tick();
  try {
    h.render();
    const button = h.audioState.mirrorAudioByPane.left;
    button.toggle(); button.toggle();
    await tick();
    assert.equal(h.calls.filter(call => call.command === "mirror_audio_start").length, 2);
    h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    release(); await tick(); await tick();
    assert.equal(h.calls.filter(call => call.command === "mirror_start").length, 1);
    assert.equal((h.render(), h.audioState.mirrorAudioByPane.left).busy, true);
  } finally { h.unmount(); await tick(); }
});

test("disconnect delegates screen restoration to backend stop", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
  await tick(); await tick();
  const commands = h.calls.filter(call => ["mirror_control", "mirror_stop"].includes(call.command)).map(call => call.command);
  assert.deepEqual(commands, ["mirror_control", "mirror_stop", "mirror_stop"]);
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_control").map(call => call.args.data), [[10, 0]]);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(h.calls.filter(call => call.command === "mirror_refresh_brightness").length, 0);
  h.unmount();
});

test("unmount delegates screen restoration to backend stop", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  h.unmount();
  await tick(); await tick();
  const commands = h.calls.filter(call => ["mirror_control", "mirror_stop"].includes(call.command)).map(call => call.command);
  assert.deepEqual(commands, ["mirror_control", "mirror_stop", "mirror_stop"]);
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_control").map(call => call.args.data), [[10, 0]]);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(h.calls.filter(call => call.command === "mirror_refresh_brightness").length, 0);
});

for (const toggleAgain of [false, true]) {
  test(`disconnect delegates screen restoration after ${toggleAgain ? "two toggles" : "one toggle"}`, async () => {
    const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
    screenPowerButton(h.render()).props.onClick();
    await tick();
    if (toggleAgain) {
      screenPowerButton(h.render()).props.onClick();
      await tick();
    }
    h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    await tick(); await tick();
    const commands = h.calls.filter(call => ["mirror_control", "mirror_toggle_screen_power", "mirror_stop"].includes(call.command));
    assert.deepEqual(commands.map(call => call.command), [
      "mirror_control", "mirror_toggle_screen_power",
      ...(toggleAgain ? ["mirror_toggle_screen_power"] : []),
      "mirror_stop", "mirror_stop",
    ]);
    assert.deepEqual(commands[0].args.data, [10, 0]);
    h.unmount();
  });
}

for (const unmount of [false, true]) {
  test(`${unmount ? "unmounting" : "disconnecting"} skips a queued screen power toggle`, async () => {
    const h = harness({ delayedKey: true });
    h.render(); await tick(); connect(h.render()); await tick();
    h.render().find(node => node.props["aria-label"] === "主页").props.onClick();
    await tick();
    screenPowerButton(h.render()).props.onClick();
    await tick();
    if (unmount) h.unmount();
    else h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    h.releaseKey(); await tick(); await tick();
    assert.equal(h.calls.some(call => call.command === "mirror_toggle_screen_power"), false);
    assert.deepEqual(h.calls.filter(call => call.command === "mirror_stop" || (call.command === "mirror_control" && call.args.data[0] === 10))
      .map(call => [call.command, call.args.data]), [
      ["mirror_control", [10, 0]],
      ["mirror_stop", undefined], ["mirror_stop", undefined],
    ]);
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(h.calls.some(call => call.command === "mirror_refresh_brightness"), false);
    if (!unmount) h.unmount();
  });
}

for (const unmount of [false, true]) {
  test(`${unmount ? "unmounting" : "cancelling startup"} while screen-off is pending still restores the phone`, async () => {
    const h = harness({ delayedScreenOff: true });
    h.render(); await tick(); connect(h.render()); await tick();
    assert.deepEqual(h.calls.filter(call => call.command === "mirror_control").map(call => call.args.data), [[10, 0]]);
    if (unmount) h.unmount();
    else h.render().find(node => node.type === "button" && node.props["aria-label"] === "取消连接").props.onClick();
    await tick();
    assert.equal(h.calls.some(call => call.command === "mirror_stop"), false);
    h.releaseScreenOff(); await tick(); await tick();
    assert.deepEqual(h.calls.filter(call => ["mirror_control", "mirror_stop"].includes(call.command))
      .map(call => [call.command, call.args.data]), [
      ["mirror_control", [10, 0]],
      ["mirror_stop", undefined], ["mirror_stop", undefined],
    ]);
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.deepEqual(h.calls.filter(call => call.command === "mirror_refresh_brightness").map(call => call.args), []);
    if (!unmount) h.unmount();
  });
}

test("windowed Escape sends Android Back from the canvas and IME input", async () => {
  const h = await swipeHarness(false);
  try {
    const canvas = h.render().find(node => node.type === "canvas");
    canvas.props.onKeyDown({ key: "a", nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
    const inputNode = h.render().find(node => node.props["aria-label"] === "电脑端中文输入");
    const input = { value: "" };
    inputNode.props.ref.current = input;

    assert.equal(h.press("Escape").prevented, true);
    assert.equal(h.press("Escape", { target: input }).prevented, true);
    assert.equal(h.press("Escape", { target: input, repeat: true }).prevented, true);
    inputNode.props.onCompositionStart({ currentTarget: input });
    assert.equal(h.press("Escape", { target: input }).prevented, undefined);
    inputNode.props.onCompositionEnd({ currentTarget: input, data: "" });
    await tick();

    const mainBackCalls = h.calls.filter(call => call.command === "mirror_main_back");
    assert.equal(mainBackCalls.length, 2);
    assert.deepEqual(mainBackCalls.map(call => call.args), Array(2).fill({ id: h.calls.find(call => call.command === "mirror_start").args.id }));
  } finally { h.unmount(); await tick(); }
});

test("mirror fullscreen covers the monitor and Escape restores the window without sending Android Back", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick(); await tick();
  assert.equal(h.host.fullscreen, true);
  const tree = h.render();
  assert.equal(tree.find(node => node.props["data-mirror-fullscreen"] === "true").props.className.includes("fixed"), true);
  assert.equal(tree.find(node => node.props["aria-label"] === "安卓连接控制").props.style.display, "none");
  tree.find(node => node.props.onKeyDownCapture).props.onKeyDownCapture({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  await tick();
  assert.equal(h.host.fullscreen, false);
  assert.equal(h.document.fullscreenElement, null);
  assert.deepEqual(h.calls.filter(call => call.command === "mirror_control").map(call => call.args.data), [[10, 0]]);
  assert.equal(h.calls.filter(call => call.command === "mirror_stop").length, 0);
  h.unmount();
});

test("fullscreen keeps the computer display awake only while the mirror is visible", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  h.render(); await tick();
  const requests = () => h.calls.filter(call => call.command === "mirror_keep_display_awake").map(call => call.args.enabled);
  assert.deepEqual(requests(), [false]);
  h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
  h.render(); await tick();
  assert.equal(requests().at(-1), true);
  h.visibility(true); await tick();
  assert.equal(requests().at(-1), false);
  h.visibility(false); await tick();
  assert.equal(requests().at(-1), true);
  await h.requestMirrorFullscreenExit();
  h.render(); await tick();
  assert.equal(requests().at(-1), false);
  h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
  h.render(); await tick();
  assert.equal(requests().at(-1), true);
  h.render(false); await tick();
  assert.equal(requests().at(-1), false);
  h.unmount(); await tick();
});

test("rapid fullscreen changes leave the latest display wake request in effect", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
  h.render();
  const exit = h.requestMirrorFullscreenExit();
  h.render();
  await exit;
  await tick();
  const requests = h.calls.filter(call => call.command === "mirror_keep_display_awake").map(call => call.args.enabled);
  assert.ok(requests.includes(true));
  assert.equal(requests.at(-1), false);
  assert.deepEqual(h.fullscreenCalls, [true, false]);
  h.unmount(); await tick();
});

test("mirror fullscreen restores maximize state so the title bar can switch window sizes", async () => {
  for (const initiallyMaximized of [false, true]) {
    const h = harness({ initiallyMaximized }); h.render(); await tick(); connect(h.render()); await tick();
    h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick(); await tick();
    assert.equal(h.host.fullscreen, true);
    await h.requestMirrorFullscreenExit();
    assert.equal(h.host.fullscreen, false);
    assert.equal(h.host.maximized, initiallyMaximized);
    await h.host.toggleMaximize();
    assert.equal(h.host.maximized, !initiallyMaximized);
    h.unmount();
  }
});

test("leaving the mirror or disconnecting exits fullscreen and preserves a previously fullscreen window", async () => {
  for (const initiallyFullscreen of [false, true]) {
    const h = harness({ initiallyFullscreen }); h.render(); await tick(); connect(h.render()); await tick();
    h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
    // 在异步原生全屏请求完成前退出。
    h.render(false); await tick();
    assert.equal(h.document.fullscreenElement, null);
    assert.equal(h.host.fullscreen, initiallyFullscreen);
    h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick(); await tick();
    h.render().find(node => node.type === "button" && node.props["aria-label"] === "断开").props.onClick();
    h.render(); await tick();
    assert.equal(h.document.fullscreenElement, null);
    assert.equal(h.host.fullscreen, initiallyFullscreen);
    connect(h.render()); await tick();
    h.render().find(node => node.props["aria-label"] === "投屏全屏").props.onClick();
    h.unmount(); await tick();
    assert.equal(h.document.fullscreenElement, null);
    assert.equal(h.host.fullscreen, initiallyFullscreen);
  }
});

test("a reopened tab discovers device changes and stops tracking while inactive", async () => {
  let devices = [];
  const h = harness({ discover: () => devices });
  h.render(); await tick();
  assert.ok(h.render().some(node => node.type === "option" && node.children.includes("未发现 USB 设备")));
  devices = [{ serial: "phone", status: "unauthorized", model: "Phone" }];
  h.deviceChange();
  await h.runTimeouts(100);
  assert.ok(h.render().some(node => node.type === "option" && node.props.value === "phone" && node.props.disabled));
  devices = [{ ...devices[0], status: "device" }];
  h.deviceChange();
  await h.runTimeouts(100);
  assert.equal(h.render().find(node => node.props["aria-label"] === "Android 设备").props.value, "phone");
  h.render(false);
  await tick();
  assert.equal(h.calls.at(-1).args.events, null);
  const count = h.calls.filter(call => call.command === "mirror_devices").length;
  h.deviceChange(); await h.runTimeouts(100);
  assert.equal(h.calls.filter(call => call.command === "mirror_devices").length, count);
  h.render(); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_devices").length, count + 1);
  h.unmount();
});

test("a failed tracker falls back to discovery until device events resume", async () => {
  const phone = { serial: "phone", status: "device", model: "Phone" };
  let devices = [phone];
  let scanFails = false;
  const h = harness({ discover: () => {
    if (scanFails) throw new Error("ADB unavailable");
    return devices;
  } });
  h.render(); await tick();
  scanFails = true;
  h.deviceChange(false);
  await h.runTimeouts(100);
  assert.equal(h.render().find(node => node.props["aria-label"] === "连接").props.disabled, true);

  scanFails = false;
  devices = [phone, { ...phone, serial: "another" }];
  await h.runTimeouts(5000);
  assert.equal(h.render().find(node => node.props["aria-label"] === "连接").props.disabled, false);
  assert.deepEqual(h.audioState.devices, devices);

  h.deviceChange();
  await h.runTimeouts(100);
  const calls = h.calls.length;
  await h.runTimeouts(5000);
  assert.equal(h.calls.length, calls);
  h.unmount();
});

test("unplugging the mirrored phone refreshes the list and leaves another phone unselected", async () => {
  const phone = { serial: "phone", status: "device", model: "Phone", transport_id: 1 };
  let devices = [phone];
  const h = harness({ discover: () => devices });
  h.render(); await tick();
  connect(h.render()); await tick();
  h.render();

  devices = [{ ...phone, serial: "another", transport_id: 2 }];
  h.deviceChange();
  await h.runTimeouts(100);
  h.render(); await tick();
  assert.deepEqual(h.audioState.devices, devices);
  assert.ok(h.calls.some(call => call.command === "mirror_stop"));
  const tree = h.render();
  assert.equal(tree.find(node => node.props["aria-label"] === "Android 设备").props.value, "");
  assert.equal(tree.find(node => node.props["aria-label"] === "连接").props.disabled, true);
  assert.equal(h.audioState.deviceSerial, phone.serial);
  h.unmount();
});

test("manual refresh requests offline recovery and overlapping scans are skipped", async () => {
  let finish;
  const h = harness({ discover: () => new Promise(resolve => { finish = resolve; }) });
  h.render(); h.poll();
  assert.equal(h.calls.filter(call => call.command === "mirror_devices").length, 1);
  assert.equal(h.calls.find(call => call.command === "mirror_devices").args.startup, true);
  assert.ok(h.render().some(node => node.type === "option" && node.children.includes("正在连接 ADB…")));
  finish([]); await tick();
  h.render().find(node => node.props["aria-label"] === "刷新设备").props.onClick();
  assert.equal(h.calls.at(-1).args.recover, true);
  assert.equal(h.calls.at(-1).args.startup, false);
  h.poll(); assert.equal(h.calls.filter(call => call.command === "mirror_devices").length, 2);
  finish([{ serial: "phone", status: "device", model: "Phone" }]); await tick();
  assert.equal(h.render().find(node => node.props["aria-label"] === "Android 设备").props.value, "phone");
  h.unmount();
});

test("device consumers share an in-flight scan and recovery follows it", async () => {
  const scans = [];
  const h = harness({ discover: () => new Promise(resolve => scans.push(resolve)) });
  h.render();
  const audioDevices = h.listConnectedDevices();
  const recovery = h.refreshDevices({ recover: true });
  assert.equal(scans.length, 1);
  scans[0]([{ serial: "offline", status: "offline" }]);
  assert.deepEqual(await audioDevices, []);
  await tick();
  assert.equal(scans.length, 2);
  assert.equal(h.calls.at(-1).args.recover, true);
  const connected = [{ serial: "phone", status: "device", model: "Phone" }];
  scans[1](connected);
  assert.deepEqual(await recovery, connected);
  assert.deepEqual(await h.refreshDevices({ maxAgeMs: 2500 }), connected);
  assert.equal(scans.length, 2);
  h.unmount();
});

test("a connected mirror reads clipboard notifications and filters duplicate and file payloads", async () => {
  const h = harness();
  h.render(); await tick(); connect(h.render()); await tick(); h.render(); await tick();
  const reads = () => h.calls.filter(call => call.command === "read_text_clipboard").length;
  const sent = () => h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 9);
  assert.equal(reads(), 1);
  h.poll(); await tick();
  assert.equal(reads(), 1);
  h.clipboardChange("hello"); await tick();
  assert.equal(sent().length, 1);
  h.clipboardChange("hello"); await tick();
  h.clipboardChange("nexusdesk:android-files:test"); await tick();
  assert.equal(sent().length, 1);
  h.unmount();
  const before = reads();
  h.clipboardChange("after disconnect"); await tick();
  assert.equal(reads(), before);
});

test("cancelling startup closes the decoder and cleans up a session that finishes starting late", async () => {
  const h = harness({ delayedStart: true });
  h.render(); await tick();
  const button = label => h.render().find(node => node.type === "button" && node.props["aria-label"] === label);
  assert.deepEqual(button("连接").children.map(child => child.type), ["Unplug"]);
  button("连接").props.onClick();
  await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_start").length, 1);
  assert.deepEqual(button("取消连接").children.map(child => child.type), ["X"]);
  button("取消连接").props.onClick();
  assert.equal(h.decoders[0].state, "closed");
  assert.equal(button("正在断开…").props.disabled, true);
  await tick();
  assert.equal(h.render().some(node => node.props["aria-label"] === "连接"), false);
  h.releaseStart(); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_stop").length, 2);
  h.unmount();
});

test("reconnect waits for both backend stop and audio context closure, including stale click handlers", async () => {
  const h = harness({ delayedStop: true, delayedAudioClose: true });
  h.render(); await tick();
  const staleConnect = h.render().find(node => node.props["aria-label"] === "连接").props.onClick;
  staleConnect(); await tick();
  h.render().find(node => node.props["aria-label"] === "断开").props.onClick();
  staleConnect(); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_start").length, 1);
  assert.equal(h.render().find(node => node.props["aria-label"] === "正在断开…").props.disabled, true);
  h.releaseStop(); await tick();
  assert.equal(h.render().some(node => node.props["aria-label"] === "连接"), false);
  h.releaseAudioClose(); await tick();
  connect(h.render()); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_start").length, 2);
  h.unmount(); await tick();
});

test("closing a tab during startup still stops the late session without updating an unmounted panel", async () => {
  const h = harness({ delayedStart: true });
  h.render(); await tick(); connect(h.render()); await tick();
  const id = h.calls.find(call => call.command === "mirror_start").args.id;
  h.unmount(); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_stop" && call.args.id === id).length, 1);
  h.releaseStart(); await tick();
  assert.equal(h.calls.filter(call => call.command === "mirror_stop" && call.args.id === id).length, 2);
});

test("H.264 config, keyframe recovery, background skipping and pointer coordinates follow the scrcpy protocol", async () => {
  const h = harness(); h.render(); await tick(); connect(h.render()); await tick();
  const config = [0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 1, 0x68, 1];
  const key = [0, 0, 1, 0x65];
  h.packet(0x80, config, Date.now());
  assert.equal(h.decoders[0].config.codec, "avc1.42001e");
  h.packet(0, [0, 0, 1, 0x61]); assert.equal(h.decoders[0].chunks.length, 0);
  h.packet(0x40, key, Date.now()); assert.equal(h.decoders[0].chunks.length, 1);
  assert.equal(h.decoders[0].chunks[0].timestamp, 123);
  assert.deepEqual([...h.decoders[0].chunks[0].data], [...config, ...key]);
  h.render(false); h.packet(0x40, [0, 0, 1, 0x65]); assert.equal(h.decoders[0].chunks.length, 1);
  const canvas = h.render().find(node => node.type === "canvas");
  const target = { width: 1080, height: 1920, focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 10, top: 20, width: 270, height: 480 }) };
  const event = { pointerId: 1, button: 0, clientX: 145, clientY: 260, currentTarget: target, preventDefault() {} };
  canvas.props.onPointerDown(event); canvas.props.onPointerUp(event); await tick();
  const controls = h.calls.filter(call => call.command === "mirror_control" && call.args.data[0] === 2);
  assert.equal(controls.length, 2);
  assert.equal(h.calls.some(call => call.command === "mirror_control" && call.args.data[0] === 0), false);
  const down = new DataView(Uint8Array.from(controls[0].args.data).buffer);
  assert.equal(down.byteLength, 32); assert.equal(down.getUint8(0), 2); assert.equal(down.getUint8(1), 0);
  assert.equal(down.getUint32(10), 540); assert.equal(down.getUint32(14), 960);
  assert.equal(down.getUint16(18), 1080); assert.equal(down.getUint16(20), 1920);
  assert.equal(controls[1].args.data[1], 1);
  h.unmount();
});

test("the worker reports packet delay and time from an overload reset to the first new drawing", () => {
  const messages = [];
  const decoders = [];
  let now = 0, report;
  const audioState = { mirrorAudioByPane: { left: null, right: null } };
  const bindings = {
    useAndroidTabAudioStore: { getState: () => audioState, setState: patch => Object.assign(audioState, typeof patch === "function" ? patch(audioState) : patch) },
    ...metrics,
    self: { postMessage: message => messages.push(message) },
    WebSocket: class {
      constructor(url) { this.url = url; bindings.socket = this; }
      send(value) { this.sent = value; }
      close() { this.closed = true; }
    },
    performance: { timeOrigin: 1000, now: () => now },
    setInterval: callback => { report = callback; },
    clearInterval: () => { report = undefined; },
    EncodedVideoChunk: class { constructor(chunk) { Object.assign(this, chunk); } },
    VideoDecoder: class {
      decodeQueueSize = 0;
      constructor(callbacks) { this.callbacks = callbacks; decoders.push(this); }
      configure() { this.state = "configured"; }
      close() { this.state = "closed"; }
      decode(chunk) { this.chunk = chunk; }
    },
  };
  const workerSource = readFileSync(new URL("../src/workers/androidMirror.worker.js", import.meta.url), "utf8");
  new Function(...Object.keys(bindings), workerSource.replace(/^import .*;\r?$/gm, ""))(...Object.values(bindings));
  const send = data => bindings.self.onmessage({ data });
  send({ type: "init", canvas: { width: 720, height: 1280, getContext: () => ({ drawImage: () => { now += 2; } }) } });
  const makePacket = (flag, bytes) => {
    const data = new ArrayBuffer(12 + bytes.length);
    const view = new DataView(data);
    view.setBigUint64(0, BigInt(flag) << 56n | 123n);
    view.setUint32(8, bytes.length);
    new Uint8Array(data).set(bytes, 12);
    return data;
  };
  const packet = (flag, bytes, forwardedAt) =>
    send({ type: "packet", id: "mirror", data: makePacket(flag, bytes), forwardedAt });
  send({ type: "start", id: "mirror", visible: true });
  packet(0x80, [0, 0, 0, 1, 0x67, 0x42, 0, 0x1e], 1000);
  packet(0x40, [0, 0, 1, 0x65], 1000);
  decoders[0].decodeQueueSize = 4;
  now = 10;
  packet(0, [0, 0, 1, 0x61], 1010);
  assert.equal(decoders.length, 1);
  decoders[0].decodeQueueSize = 8;
  now = 20;
  packet(0, [0, 0, 1, 0x61], 1005);
  now = 30;
  packet(0x40, [0, 0, 1, 0x65], 1025);
  now = 40;
  decoders[1].callbacks.output({ timestamp: 123, displayWidth: 720, displayHeight: 1280, close() {} });
  now = 1000;
  report();
  const stats = messages.find(message => message.type === "stats");
  assert.equal(stats.id, "mirror");
  assert.equal(stats.queueResets, 1);
  assert.equal(stats.waitingDrops, 1);
  assert.equal(stats.pageToWorkerMs.max, 15);
  assert.equal(stats.decodeToOutputMs.max, 10);
  assert.equal(stats.drawCallMs.max, 2);
  assert.equal(stats.resetToDrawMs.max, 22);
  send({ type: "stop", id: "mirror" });
  assert.equal(report, undefined);

  send({ type: "start", id: "mirror", visible: true });
  send({ type: "socket", id: "old-session", url: "ws://127.0.0.1:12345/old" });
  assert.equal(bindings.socket, undefined);
  send({ type: "socket", id: "mirror", url: "ws://127.0.0.1:12345/token" });
  const socket = bindings.socket;
  socket.onopen();
  socket.onmessage({ data: makePacket(0x80, [0, 0, 0, 1, 0x67, 0x42, 0, 0x1e]) });
  socket.onmessage({ data: makePacket(0x40, [0, 0, 1, 0x65]) });
  assert.equal(socket.sent, "ack");
  report();
  assert.equal(messages.at(-1).transport, "socket");
  packet(0x80, [0, 0, 0, 1, 0x67, 0x42, 0, 0x1e], 2000);
  assert.equal(socket.closed, true);
  report();
  assert.equal(messages.at(-1).transport, "ipc");
  send({ type: "stop", id: "mirror" });
});
