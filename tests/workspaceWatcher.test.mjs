import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import debounce from "lodash/debounce.js";
import { assetsUrl, paths as pathUtils } from "./helpers/loadSource.mjs";

const { canReadAsText } = await import(assetsUrl);

async function fixture(refreshFiles = paths => paths) {
  const listeners = new Map();
  const windowListeners = new Map();
  const calls = [];
  const timers = new Map();
  let onStateChange;
  let cleanup;
  let poll;
  const state = {
    rootPath: "project", fileTreeData: [], leftTabs: [], rightTabs: [], projectTreeOpenState: {},
    loadDirectory: async path => calls.push(["directory", path]),
    refreshTreeStatuses: async () => {},
    fetchLogicalTree: async () => calls.push("logical"),
  };
  const setState = update => {
    const previous = { ...state };
    Object.assign(state, typeof update === "function" ? update(state) : update);
    onStateChange?.(state, previous);
  };
  globalThis.__watcherTest = {
    logTreeDiagnostic() {},
    useEffect: fn => { cleanup = fn(); }, debounce,
    listen: async (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); },
    useWorkspaceStore: {
      getState: () => state, setState,
      subscribe: fn => { onStateChange = fn; return () => { onStateChange = undefined; }; },
    },
    refreshOpenFiles: async (paths, options) => { calls.push(["files", paths]); return refreshFiles(paths, options); },
    fsApi: { invalidateTreeFiles() {}, syncProjectIndex: async (root, paths) => calls.push(["index", root, paths]) },
    gitApi: { invalidateStatus() {} },
    isSnapshot: false,
    isNonLocalFilePath: pathUtils.isNonLocalFilePath, isWithinPath: pathUtils.isWithinPath, pathKey: pathUtils.pathKey,
    canReadAsText,
    setInterval: fn => { poll = fn; },
    clearInterval: () => { poll = undefined; },
    setTimeout: (fn, delay) => { timers.set(fn, delay); return fn; },
    clearTimeout: fn => timers.delete(fn),
    window: {
      addEventListener: (name, fn) => windowListeners.set(name, fn),
      removeEventListener: name => windowListeners.delete(name),
      dispatchEvent() {},
    },
  };
  const source = readFileSync(new URL("../src/hooks/useWorkspaceWatcher.ts", import.meta.url), "utf8").replace(/^import .*;$/gm, "");
  const compiled = ts.transpileModule(`const { ${Object.keys(globalThis.__watcherTest).join(", ")} } = globalThis.__watcherTest;\n` + source,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const { useWorkspaceWatcher } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}#${Math.random()}`);
  useWorkspaceWatcher();
  return { state, setState, calls, timers, cleanup, poll: () => poll(), focus: () => windowListeners.get("focus")(),
    emit: (paths, overflow = false) => listeners.get("workspace-changed")({ payload: { root: "project", paths, overflow } }) };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 350));

test("polling and focus include open local text files outside the project", async () => {
  const f = await fixture();
  try {
    f.state.rootPath = "C:/Project";
    f.state.leftTabs = [{ path: "C:/Project/note.md" }, { path: "D:/Notes/shared.md" },
      { path: "sftp://server/private.md" }, { path: "D:/Notes/image.png" }, { path: "D:/Notes/history.md", revision: "123" }];
    f.state.rightTabs = [{ path: "d:/notes/Shared.md" }, { path: "D:/Notes/other.md" },
      { path: "ftp://server/private.md" }, { path: "android://device/note.md" }, { path: "D:/Notes/diff.md", diff: "" }];
    f.poll();
    assert.deepEqual(f.calls, [["files", ["C:/Project"]], ["files", ["d:/notes/Shared.md"]], ["files", ["D:/Notes/other.md"]]]);

    await new Promise(resolve => setImmediate(resolve));
    f.calls.length = 0;
    f.state.rootPath = "sftp://server/project";
    f.state.leftTabs = [{ path: "sftp://server/project/note.md" }];
    f.state.rightTabs = [{ path: "D:/Notes/other.md" }];
    f.focus();
    assert.deepEqual(f.calls, [["files", ["D:/Notes/other.md"]], "logical"]);

    await Promise.resolve();
    f.calls.length = 0;
    f.state.rightTabs = [];
    f.poll();
    assert.deepEqual(f.calls, []);
  } finally { f.cleanup(); }
});

test("a slow external file times out independently and is retried after reopening", async () => {
  const slow = "//server/share/slow.md";
  const fast = "D:/Notes/fast.md";
  const signals = [];
  const f = await fixture((paths, options) => {
    if (paths[0] !== slow) return paths;
    signals.push(options.signal);
    return new Promise(() => {});
  });
  try {
    f.setState({ leftTabs: [{ path: slow }, { path: fast }], rightTabs: [{ path: slow }] });
    f.poll();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...f.timers.values()], [3000]);
    f.poll();
    assert.deepEqual(f.calls, [
      ["files", ["project"]], ["files", [slow]], ["files", [fast]],
      ["files", ["project"]], ["files", [fast]],
    ]);
    const [expire] = f.timers.keys();
    expire();
    assert.equal(signals[0].aborted, true);
    assert.equal(f.state.leftTabs[0].autoRefreshTimedOut, true);
    assert.equal(f.state.rightTabs[0].autoRefreshTimedOut, true);
    assert.equal(f.state.leftTabs[1].autoRefreshTimedOut, undefined);
    f.focus();
    assert.equal(signals.length, 1);

    f.setState({ leftTabs: [], rightTabs: [] });
    f.setState({ leftTabs: [{ path: slow }] });
    f.poll();
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);
    f.setState({ leftTabs: [] });
    assert.equal(signals[1].aborted, true);
  } finally { f.cleanup(); }
});

test("matching saved content skips directory reload and duplicate indexing", async () => {
  const f = await fixture(() => []);
  try {
    f.emit(["project/own.md"]);
    await settle();
    assert.deepEqual(f.calls, [["files", ["project/own.md"]]]);
  } finally { f.cleanup(); }
});

test("lost events refresh every directory and the index even when open files are unchanged", async () => {
  const f = await fixture(() => []);
  f.state.fileTreeData = [
    { id: "project/node_modules", isLeaf: false, children: [] },
    { id: "project/notes", isLeaf: false, children: [] },
  ];
  try {
    f.emit([], true);
    await settle();
    assert.deepEqual(f.calls, [
      ["files", ["project"]], ["directory", "project"],
      ["directory", "project/node_modules"], ["directory", "project/notes"],
      ["index", "project", undefined], "logical",
    ]);
  } finally { f.cleanup(); }
});

test("focus refreshes expanded local directories", async () => {
  const f = await fixture();
  f.state.projectTreeOpenState = { project: { physical: { "project/open": true, "project/closed": false } } };
  try {
    f.focus();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.filter(call => call[0] === "directory"), [
      ["directory", "project"], ["directory", "project/open"],
    ]);
  } finally { f.cleanup(); }
});

test("a ready watcher replaces periodic checks only for covered project files", async () => {
  const f = await fixture();
  try {
    f.setState({ watchedRootPath: "project", leftTabs: [{ path: "project/note.md" }, { path: "project/.git/config" }] });
    f.poll();
    assert.deepEqual(f.calls, [["files", ["project/.git/config"]]]);
    await new Promise(resolve => setImmediate(resolve));
    f.calls.length = 0;
    f.focus();
    assert.deepEqual(f.calls[0], ["files", ["project"]]);
    await new Promise(resolve => setImmediate(resolve));
    f.calls.length = 0;
    f.emit([], true);
    f.poll();
    assert.deepEqual(f.calls, [["files", ["project"]]]);
    await new Promise(resolve => setImmediate(resolve));
    f.emit(["project/note.md"]);
    f.calls.length = 0;
    f.poll();
    assert.deepEqual(f.calls, [["files", ["project/.git/config"]]]);
  } finally { f.cleanup(); }
});

test("focus reads each Windows directory only once when saved paths have aliases", async () => {
  const f = await fixture();
  const root = "C:\\Final";
  f.state.rootPath = root;
  f.state.projectTreeOpenState = { "c:/final": { physical: {
    "c:/final": true, "C:/Final\\日期": true, "c:/final/日期": true,
  } } };
  try {
    f.focus();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.filter(call => call[0] === "directory"), [
      ["directory", root], ["directory", "C:/Final\\日期"],
    ]);
  } finally { f.cleanup(); }
});

test("watcher retains same-path events after saving, merges paths and cancels pending work", async () => {
  const f = await fixture();
  try {
    f.emit(["project/own.md"]);
    await settle();
    assert.deepEqual(f.calls, [["files", ["project/own.md"]], ["directory", "project"],
      ["index", "project", ["project/own.md"]], "logical"]);
    f.calls.length = 0;
    f.emit(["project/own.md", "project/external.md"]);
    f.emit(["project/external.md", "project/other.md"]);
    await settle();
    assert.deepEqual(f.calls, [["files", ["project/own.md", "project/external.md", "project/other.md"]], ["directory", "project"],
      ["index", "project", ["project/own.md", "project/external.md", "project/other.md"]], "logical"]);
    f.calls.length = 0;
    f.emit(["project/later.md"]);
    f.cleanup();
    await settle();
    assert.deepEqual(f.calls, []);
  } finally { f.cleanup(); }
});

test("only affected loaded directories refresh, including empty directories and renamed subtrees", async () => {
  const f = await fixture();
  f.state.fileTreeData = [
    { id: "project/empty", isLeaf: false, children: [] },
    { id: "project/other", isLeaf: false, children: [] },
    { id: "project/old", isLeaf: false, children: [{ id: "project/old/nested", isLeaf: false, children: [] }] },
  ];
  try {
    f.emit(["project/empty/new.md"]);
    await settle();
    assert.deepEqual(f.calls.filter(call => call[0] === "directory"), [["directory", "project/empty"]]);
    f.calls.length = 0;
    f.emit(["project/old", "project/renamed"]);
    await settle();
    assert.deepEqual(f.calls.filter(call => call[0] === "directory"), [
      ["directory", "project"], ["directory", "project/old"], ["directory", "project/old/nested"],
    ]);
  } finally { f.cleanup(); }
});

test("events arriving during indexing merge into one subsequent batch", async () => {
  const f = await fixture();
  let release;
  let indexes = 0;
  globalThis.__watcherTest.fsApi.syncProjectIndex = async (root, paths) => {
    f.calls.push(["index", root, paths]);
    if (++indexes === 1) await new Promise(resolve => { release = resolve; });
  };
  try {
    f.emit(["project/first.md"]);
    await settle();
    f.emit(["project/second.md"]);
    await settle();
    f.emit(["project/third.md"]);
    await settle();
    assert.equal(indexes, 1);
    release();
    await settle();
    assert.deepEqual(f.calls.filter(call => call[0] === "index").map(call => call[2]), [
      ["project/first.md"], ["project/second.md", "project/third.md"],
    ]);
  } finally { f.cleanup(); }
});


test("event bursts schedule one shared Git refresh and unchanged indexes skip logical reload", async () => {
  const f = await fixture();
  let invalidations = 0;
  let statuses = 0;
  globalThis.__watcherTest.gitApi.invalidateStatus = () => { invalidations++; };
  f.state.refreshTreeStatuses = async () => { statuses++; };
  globalThis.__watcherTest.fsApi.syncProjectIndex = async () => false;
  try {
    for (let i = 0; i < 100; i++) f.emit([`project/file${i}.ts`]);
    assert.equal(invalidations, 0);
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(invalidations, 1);
    assert.equal(statuses, 1);
    assert.equal(f.calls.includes("logical"), false);
    assert.equal(f.calls.filter(call => call[0] === "directory").length, 1);
  } finally { f.cleanup(); }
});
