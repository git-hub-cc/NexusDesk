import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { assetsUrl, paths } from "./helpers/loadSource.mjs";
import { isRecord, isStringArray, parseDroppedPaths } from "../src/utils/jsonTypes.ts";

const { isAudio, isImage, isVideo } = await import(assetsUrl);

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8")
  .replace(/^import .*;\r?$/gm, "").replace(/^export /gm, ""), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const { parseAndroidFiles, topLevelAndroidPaths } = new Function("isRecord", "isStringArray", "topLevelPaths",
  `${compile("../src/features/android/utils/androidTransfer.ts")}\nreturn { parseAndroidFiles, topLevelAndroidPaths };`)(
  isRecord, isStringArray, paths.topLevelPaths);
const readFileDrag = new Function("parseDroppedPaths",
  `${compile("../src/components/explorer/fileDrag.ts")}\nreturn readFileDrag;`)(parseDroppedPaths);
const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
const flatten = node => Array.isArray(node) ? node.flatMap(flatten)
  : node && typeof node === "object" ? [node, ...flatten(node.children)] : [];
const tick = () => new Promise(resolve => setImmediate(resolve));
const treeDndManager = {};

function harness({ confirmed = true, failDelete = false, failMove = false, listFiles, listApps } = {}) {
  const states = [], refs = [], callbacks = [], effects = [], calls = [], tabs = [], confirmations = [];
  let si = 0, ri = 0, ei = 0, ci = 0;
  const bindings = {
    ANDROID_FILE_TYPE: "application/x-nexusdesk-android-files",
    fileDragKind: data => data.types.includes("application/x-nexusdesk-files") ? "physical" : null,
    useFileDropTarget: () => ({
      target: null,
      over(event, effect) {
        event.preventDefault(); event.stopPropagation();
        event.dataTransfer.dropEffect = effect;
      },
      leave() {},
    }),
    parseAndroidFiles,
    flushPendingWrites: async () => {},
    readFileDrag,
    treeDndManager,
    uploadLocalFiles: async (serial, paths, remoteDir) => {
      calls.push({ command: "upload", args: { serial, paths, remoteDir } });
      return { count: paths.length, renamed: [] };
    },
    React, createContext: () => ({ Provider: "provider" }), useEffectEvent: callback => callback,
    useEffect: (callback, deps) => {
      if (!listFiles && !listApps) return;
      const index = ei++;
      const previous = effects[index];
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) {
        effects[index] = { callback, deps, cleanup: previous?.cleanup };
      }
    },
    useCallback: (callback, deps) => {
      const index = ci++;
      const entry = callbacks[index];
      if (!entry || deps.some((dep, i) => dep !== entry.deps[i])) callbacks[index] = { callback, deps };
      return callbacks[index].callback;
    },
    useMemo: callback => callback(),
    useState: initial => {
      const i = si++; if (!(i in states)) states[i] = initial;
      return [states[i], next => { states[i] = typeof next === "function" ? next(states[i]) : next; }];
    },
    useRef: initial => refs[ri++] ??= { current: initial },
    useElementSize: () => [null, { width: 300, height: 600 }],
    useDeleteConfirmation: () => ({ confirmDelete: async request => { confirmations.push(request); return confirmed; }, confirmationDialog: null }),
    useWorkspaceStore: { getState: () => ({ openTab: tab => tabs.push(tab) }) },
    CreateNameDialog: "create-name-dialog", validateEntryName: () => undefined,
    isAudio, isImage, isVideo,
    topLevelAndroidPaths,
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === "mirror_delete_files" && failDelete) throw new Error("permission denied");
      if (command === "mirror_move_files") {
        if (failMove) throw new Error("目标已存在同名项目");
        return args.paths.length;
      }
      if (command === "mirror_list_files") return listFiles ? listFiles(args) : [];
      if (command === "android_list_apps") return listApps();
      return command === "mirror_read_image" ? "data:image/png;base64,AP+A" : "<svg/>";
    },
    ContextMenu: { Root: "menu", Trigger: "trigger", Portal: "portal", Content: "content", Item: "item" },
    ArrowUp: "up", ChevronRight: "right", FolderPlus: "folder-plus", RefreshCw: "refresh", Minus: "minimize", Tree: "tree",
    Play: "play", Search: "search", Square: "stop", Trash2: "trash",
    window: { setInterval: () => 0, addEventListener() {}, removeEventListener() {}, confirm: () => true },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  };
  const component = listApps ? "AndroidAppManager" : "AndroidFileManager";
  const Component = new Function(...Object.keys(bindings), `${compile(`../src/components/editor/android/${component}.tsx`)}\nreturn ${component};`)(...Object.values(bindings));
  const render = (visible = true) => {
    si = ri = ei = ci = 0;
    const tree = Component({ serial: "phone", visible, onMinimize() {} });
    effects.forEach(effect => {
      if (!effect.callback) return;
      effect.cleanup?.();
      effect.cleanup = effect.callback();
      effect.callback = null;
    });
    return flatten(tree);
  };
  const actions = () => render().find(node => node.type === "provider").props.value;
  return { render, actions, calls, tabs, confirmations };
}

test("reopening file management retries a failed initial directory listing", async () => {
  let available = false;
  const h = harness({ listFiles: () => {
    if (!available) throw new Error("device offline");
    return [];
  } });
  h.render();
  await tick();
  assert.match(h.render().find(node => node.props.role === "alert").children.join(""), /device offline/);
  h.render(false);
  available = true;
  h.render();
  await tick();
  assert.equal(h.render().some(node => node.props.role === "alert"), false);
  assert.deepEqual(h.calls.map(call => call.args.path), ["/sdcard", "/sdcard"]);
});

test("reopening app management blocks cached actions until a refresh succeeds", async () => {
  const app = { package_name: "com.example.app", apk_path: null, system: false, enabled: true };
  let list = () => [app];
  const h = harness({ listApps: () => list() });
  const row = tree => tree.find(node => node.props.key === app.package_name);
  const actions = tree => tree.filter(node => node.type === "button" && ["启动", "停止", "卸载"].includes(node.children.at(-1)));
  h.render();
  await tick();
  row(h.render()).props.onClick();
  assert.deepEqual(actions(h.render()).map(node => node.props.disabled), [false, false, false]);

  h.render(false);
  let rejectRefresh;
  list = () => new Promise((_, reject) => { rejectRefresh = reject; });
  h.render();
  assert.ok(actions(h.render()).every(node => node.props.disabled));
  row(h.render()).props.onDoubleClick();
  rejectRefresh(new Error("device offline"));
  await tick();
  const failed = h.render();
  assert.ok(actions(failed).every(node => node.props.disabled));
  row(failed).props.onDoubleClick();
  assert.ok(h.calls.every(call => call.command === "android_list_apps"));
  const refresh = failed.find(node => node.props["aria-label"] === "刷新应用");
  assert.equal(refresh.props.disabled, false);
  list = () => [app];
  refresh.props.onClick();
  await tick();
  assert.deepEqual(actions(h.render()).map(node => node.props.disabled), [false, false, false]);
});

test("Android images open with image data while SVG keeps editable source text", async () => {
  const h = harness();
  const tree = h.render().find(node => node.type === "tree");
  assert.equal(tree.props.dndManager, treeDndManager);
  for (const name of ["中文.png", "icon.svg"]) {
    tree.props.onActivate({ data: { name, path: `/sdcard/${name}`, is_dir: false } });
    await tick();
  }
  assert.deepEqual(h.calls.map(call => call.command), ["mirror_read_image", "mirror_read_file"]);
  assert.equal(h.tabs[0].content, "data:image/png;base64,AP+A");
  assert.equal(h.tabs[0].path, "android://phone/sdcard/中文.png");
  assert.equal(h.tabs[1].content, "<svg/>");
});

const androidDrag = (paths, serial = "phone") => ({
  preventDefault() {}, stopPropagation() {},
  dataTransfer: {
    types: ["application/x-nexusdesk-android-files"],
    getData: () => JSON.stringify({ serial, paths }),
  },
});

test("Android drops move selected roots and refresh both directories after success or failure", async () => {
  for (const failMove of [false, true]) {
    const h = harness({ failMove });
    const event = androidDrag(["/sdcard/a", "/sdcard/a/child", "/sdcard/b"]);
    h.actions().dragOver(event, "/sdcard/Download");
    assert.equal(event.dataTransfer.dropEffect, "move");
    h.actions().drop(event, "/sdcard/Download");
    await tick();
    assert.deepEqual(h.calls[0], { command: "mirror_move_files", args: { serial: "phone", paths: ["/sdcard/a", "/sdcard/b"], remoteDir: "/sdcard/Download" } });
    assert.deepEqual(h.calls.slice(1).map(call => call.args.path).sort(), ["/sdcard", "/sdcard/Download"]);
    if (failMove) assert.match(h.render().find(node => node.props.role === "alert").children.join(""), /同名/);
  }
});

test("Android drops reject descendants and other devices, and skip the current directory", async () => {
  for (const [directory, serial, error] of [
    ["/sdcard/a/child", "phone", /自身或子目录/],
    ["/sdcard/a", "phone", /自身或子目录/],
    ["/sdcard/Download", "other", /不同安卓设备/],
    ["/sdcard", "phone", null],
  ]) {
    const h = harness();
    h.actions().drop(androidDrag(["/sdcard/a"], serial), directory);
    await tick();
    assert.deepEqual(h.calls, []);
    if (error) assert.match(h.render().find(node => node.props.role === "alert").children.join(""), error);
  }
});

test("local drops still upload instead of moving", async () => {
  const h = harness();
  const event = { preventDefault() {}, stopPropagation() {}, dataTransfer: {
    types: ["application/x-nexusdesk-files"], getData: () => '["C:/a.txt"]',
  } };
  h.actions().dragOver(event, "/sdcard");
  assert.equal(event.dataTransfer.dropEffect, "copy");
  h.actions().drop(event, "/sdcard");
  await tick();
  assert.deepEqual(h.calls[0], { command: "upload", args: { serial: "phone", paths: ["C:/a.txt"], remoteDir: "/sdcard" } });
});

test("cancelling deletion sends no device command", async () => {
  const h = harness({ confirmed: false });
  h.actions().remove([{ path: "/sdcard/a" }]);
  await tick();
  assert.equal(h.confirmations[0].permanent, true);
  assert.deepEqual(h.calls, []);
});

test("confirmed deletion prunes nested selections and refreshes after success or failure", async () => {
  for (const failDelete of [false, true]) {
    const h = harness({ failDelete });
    const entries = ["/sdcard/a", "/sdcard/a/child", "/sdcard/b"].map(path => ({ path }));
    const select = () => h.render().find(node => node.type === "tree").props.onSelect(entries.map(data => ({ data })));
    select();
    h.render().find(node => typeof node.props.onKeyDown === "function").props.onKeyDown({ key: "Delete", preventDefault() {}, stopPropagation() {} });
    await tick();
    assert.deepEqual(h.calls[0], { command: "mirror_delete_files", args: { serial: "phone", paths: ["/sdcard/a", "/sdcard/b"] } });
    assert.deepEqual(h.calls[1], { command: "mirror_list_files", args: { serial: "phone", path: "/sdcard" } });
    if (failDelete) assert.match(h.render().find(node => node.props.role === "alert").children.join(""), /permission denied/);
  }
});

test("creating an Android folder invokes the device command and refreshes the current directory", async () => {
  const h = harness();
  const toolbar = h.render().find(node => node.props["aria-label"] === "新建文件夹");
  toolbar.props.onClick();
  await h.render().find(node => node.type === "create-name-dialog").props.onCreate("Notes");
  await tick();
  assert.deepEqual(h.calls.slice(-2), [
    { command: "mirror_create_folder", args: { serial: "phone", parent: "/sdcard", name: "Notes" } },
    { command: "mirror_list_files", args: { serial: "phone", path: "/sdcard" } },
  ]);
});
