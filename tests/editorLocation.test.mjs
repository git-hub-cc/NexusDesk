import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { EditorState, StateEffect } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { syncEditorContent } from "../src/components/editor/code/syncEditorContent.ts";
import ts from "typescript";
import { isRecord } from "../src/utils/jsonTypes.ts";
import { isNonLocalFilePath } from "../src/utils/paths.ts";

const markdown = readFileSync(new URL("../src/components/editor/markdown/MarkdownEditor.tsx", import.meta.url), "utf8");
const editor = readFileSync(new URL("../src/components/editor/code/CodeMirrorEditor.tsx", import.meta.url), "utf8");

function compositionHarness(content = "original", anchor = 3) {
  const ast = ts.createSourceFile("CodeMirrorEditor.tsx", editor, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const handlers = [];
  const visit = node => {
    if (ts.isPropertyAssignment(node) && ["compositionstart", "compositionend"].includes(node.name.getText(ast))) {
      handlers.push(node.getText(ast));
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const tab = { id: "note", path: "note.md", content };
  const queued = [];
  let timer;
  let revision = 0;
  let dispatches = 0;
  const view = {
    composing: false,
    scrollSnapshot: () => StateEffect.define().of(0),
    state: EditorState.create({ doc: content, selection: { anchor } }),
    dispatch: transaction => { dispatches++; view.state = view.state.update(transaction).state; },
  };
  const context = {
    syncEditorContent,
    composing: { current: false }, syncingContent: { current: false },
    activeTabIdRef: { current: tab.id }, tabRef: { current: tab }, viewRef: { current: view },
    previousTabId: { current: tab.id }, pendingCompositionFlush: { current: false },
    activeTabId: tab.id, activeTab: tab, pane: "left", compositionRevision: 0,
    useWorkspaceStore: { getState: () => ({ leftTabs: [tab] }) },
    updateLinkState() {}, pushNavLocation() {}, flushEditorContent() {},
    queueEditorContent: (_id, value) => queued.push(value.toString()),
    hasPendingEditorContent: () => queued.length > 0,
    setCompositionRevision: update => { revision = update(revision); },
    setTimeout: callback => { timer = callback; return 1; }, clearTimeout: () => { timer = undefined; },
    useEffect: callback => callback(),
  };
  const declarations = "let compositionTimer; let compositionStartDoc; let compositionReloadToken;";
  vm.runInNewContext(ts.transpile(`${declarations}\nvar handlers = {${handlers.join(",")}};`), context);
  const syncStart = editor.lastIndexOf("  useEffect(() => {", editor.indexOf("const pendingLocalEdit ="));
  const syncEnd = editor.indexOf("\n  }, [", syncStart);
  return {
    tab, queued,
    start: () => context.handlers.compositionstart(null, view),
    end: () => context.handlers.compositionend(null, view),
    finish: () => { const callback = timer; timer = undefined; callback(); },
    edit: text => { view.state = EditorState.create({ doc: text, selection: { anchor } }); },
    sync: () => vm.runInNewContext(`${editor.slice(syncStart, syncEnd)}\n  });`, context),
    get content() { return view.state.doc.toString(); },
    get cursor() { return view.state.selection.main.head; },
    get revision() { return revision; },
    get dispatches() { return dispatches; },
  };
}

test("external edits on both sides keep the cursor in the same paragraph", () => {
  const harness = compositionHarness("abc\r\ndef\r\nghi", 5);
  harness.tab.content = "abc\r\ndef\r\nghi!";
  harness.sync();
  assert.equal(harness.cursor, 5);
  harness.tab.content = "标题\nabc\ndef\nghi?";
  harness.sync();
  assert.equal(harness.cursor, 8);
  assert.equal(harness.content, harness.tab.content);
});

test("full replacement clamps a backwards selection and keeps sync out of undo", () => {
  const view = {
    state: EditorState.create({ doc: "abcdef", selection: { anchor: 5, head: 2 }, extensions: history() }),
    scrollSnapshot: () => StateEffect.define().of(0),
    dispatch(transaction) { this.state = this.state.update(transaction).state; },
  };
  const syncing = { current: false };
  syncEditorContent(view, "中文正文", syncing);
  assert.equal(view.state.selection.main.anchor, 4);
  assert.equal(view.state.selection.main.head, 2);
  assert.equal(undoDepth(view.state), 0);
  view.dispatch({ changes: { from: 2, insert: "新" } });
  syncEditorContent(view, "中文新正文!", syncing);
  assert.equal(undo({ state: view.state, dispatch: transaction => { view.state = transaction.state; } }), true);
  assert.equal(view.state.doc.toString(), "中文正文!");
  assert.equal(syncing.current, false);
});

test("composition completion protects final input from stale store content", () => {
  const harness = compositionHarness();
  harness.start();
  harness.edit("original中文");
  harness.end();
  harness.sync();
  assert.equal(harness.dispatches, 0);
  harness.finish();
  harness.sync();
  assert.deepEqual(harness.queued, ["original中文"]);
  assert.equal(harness.content, "original中文");
  assert.equal(harness.revision, 1);
});

test("a new composition keeps protection active until the latest completion", () => {
  const harness = compositionHarness();
  harness.start();
  harness.edit("original中");
  harness.end();
  harness.start();
  harness.edit("original中文");
  harness.sync();
  assert.equal(harness.dispatches, 0);
  assert.equal(harness.revision, 0);
  harness.end();
  harness.finish();
  harness.sync();
  assert.deepEqual(harness.queued, ["original中文"]);
  assert.equal(harness.content, "original中文");
  assert.equal(harness.revision, 1);
});

test("cancelled composition preserves the cursor in a CRLF document", () => {
  const harness = compositionHarness("abc\r\ndef", 5);
  harness.start();
  harness.edit("abc\nd拼ef");
  harness.edit("abc\ndef");
  harness.end();
  harness.finish();
  harness.sync();
  assert.equal(harness.cursor, 5);
  assert.equal(harness.dispatches, 0);
  assert.deepEqual(harness.queued, []);
});

test("cancelled composition retries deferred external content after completion", () => {
  const harness = compositionHarness();
  harness.start();
  harness.tab.content = "external update";
  harness.end();
  harness.sync();
  assert.equal(harness.dispatches, 0);
  harness.finish();
  harness.sync();
  assert.deepEqual(harness.queued, []);
  assert.equal(harness.content, "external update");
});

test("explicit reload during composition takes precedence over local composition", () => {
  const harness = compositionHarness();
  harness.start();
  harness.edit("original中文");
  harness.tab.content = "reloaded";
  harness.tab.reloadToken = 1;
  harness.end();
  harness.sync();
  assert.equal(harness.dispatches, 0);
  harness.finish();
  harness.sync();
  assert.deepEqual(harness.queued, []);
  assert.equal(harness.content, "reloaded");
});

test("a consecutive composition starts from the reloaded document", () => {
  const harness = compositionHarness("original", 4);
  harness.start();
  harness.edit("orig中inal");
  harness.tab.content = "disk";
  harness.tab.reloadToken = 1;
  harness.sync();
  harness.end();
  harness.start();
  assert.equal(harness.content, "disk");
  assert.equal(harness.cursor, 4);
  harness.edit(`${harness.content}文`);
  harness.end();
  harness.finish();
  harness.sync();
  assert.deepEqual(harness.queued, ["disk文"]);
  assert.equal(harness.content, "disk文");
});

function previewHarness() {
  let cleanup;
  const state = { rootPath: "project-a", leftTabs: [{ id: "a" }, { id: "b" }], rightTabs: [{ id: "a" }] };
  const disk = new Map();
  const positions = readFileSync(new URL("../src/components/editor/markdown/previewPositions.ts", import.meta.url), "utf8").replace(/^import .*;$/gm, "").replace("export const", "const");
  const source = positions + markdown.slice(markdown.indexOf("function MarkdownPreviewPane("), markdown.indexOf("const MarkdownPreview ="));
  const context = {
    isRecord,
    React: { createElement() {} },
    useLayoutEffect: setup => { cleanup = setup(); },
    useWorkspaceStore: { getState: () => state },
    window: new EventTarget(),
    readUI: (root, category) => disk.get(`${root}:${category}`),
    writeUI: (root, category, value) => disk.set(`${root}:${category}`, value),
  };
  vm.runInNewContext(ts.transpile(source + "\nglobalThis.mount = MarkdownPreviewPane;", { jsx: ts.JsxEmit.React }), context);
  return {
    state,
    mount(pane, tabId) {
      const element = { scrollTop: 0, scrollLeft: 0 };
      context.mount({ pane, tabId, previewRef: { current: element } });
      return { element, unmount: cleanup };
    },
  };
}

test("Markdown tabs restore independent vertical and horizontal reading positions", () => {
  const harness = previewHarness();
  const a = harness.mount("left", "a");
  a.element.scrollTop = 1200;
  a.element.scrollLeft = 80;
  a.unmount();
  const b = harness.mount("left", "b");
  assert.equal(b.element.scrollTop, 0);
  b.element.scrollTop = 300;
  b.unmount();
  const restored = harness.mount("left", "a");
  assert.equal(restored.element.scrollTop, 1200);
  assert.equal(restored.element.scrollLeft, 80);
  restored.unmount();
  assert.equal(harness.mount("left", "b").element.scrollTop, 300);
});

test("preview positions survive media tabs and remain independent between panes", () => {
  const harness = previewHarness();
  const left = harness.mount("left", "a");
  left.element.scrollTop = 900;
  left.unmount();
  const right = harness.mount("right", "a");
  assert.equal(right.element.scrollTop, 0);
  right.element.scrollTop = 200;
  right.unmount();
  assert.equal(harness.mount("left", "a").element.scrollTop, 900);
  assert.equal(harness.mount("right", "a").element.scrollTop, 200);
});

test("closed previews retain their saved positions before reopening", () => {
  const harness = previewHarness();
  const a = harness.mount("left", "a");
  a.element.scrollTop = 600;
  harness.state.leftTabs = [{ id: "b" }];
  a.unmount();
  harness.state.leftTabs.push({ id: "a" });
  assert.equal(harness.mount("left", "a").element.scrollTop, 600);
});

test("preview reading positions stay isolated when projects share tab IDs", () => {
  const harness = previewHarness();
  const a = harness.mount("left", "a");
  a.element.scrollTop = 750;
  harness.state.rootPath = "project-b";
  a.unmount(); // 使用即将离开的项目的命名空间捕获状态。
  assert.equal(harness.mount("left", "a").element.scrollTop, 0);
  harness.state.rootPath = "project-a";
  assert.equal(harness.mount("left", "a").element.scrollTop, 750);
});

test("source location is captured on tab change before the outgoing DOM is hidden", () => {
  let listener;
  let saved;
  const view = { top: 1000, anchor: 2300, scrollDOM: new EventTarget() };
  const source = editor.slice(editor.indexOf("function trackEditorLocation("), editor.indexOf("const CodeMirrorEditorImpl"));
  const context = {
    window: new EventTarget(),
    useWorkspaceStore: {
      getState: () => ({ rootPath: "project-a" }),
      subscribe: callback => {
        listener = callback;
        return () => { listener = undefined; };
      },
    },
    saveLocation: (pane, id, view, root) => {
      saved = { pane, id, root, top: view.top, anchor: view.anchor };
    },
  };
  vm.runInNewContext(ts.transpile(source), context);
  const stopTracking = context.trackEditorLocation(view, "left", () => "a", () => "a");
  listener({ activeLeftTabId: "b", rootPath: "project-b" }, { activeLeftTabId: "a", rootPath: "project-a" });
  view.top = 0; // Store 通知后，React 隐藏或移除旧编辑器。
  assert.deepEqual(saved, { pane: "left", id: "a", root: "project-a", top: 1000, anchor: 2300 });
  saved = undefined;
  listener({ activeLeftTabId: "b" }, { activeLeftTabId: "b" });
  assert.equal(saved, undefined, "autosave updates must not overwrite the cached location");
  listener({ activeLeftTabId: "c" }, { activeLeftTabId: "b" });
  assert.equal(saved, undefined, "background editors must not capture another tab's location");
  stopTracking();
  assert.equal(listener, undefined);
  saved = undefined;
  view.scrollDOM.dispatchEvent(new Event("scroll"));
  context.window.dispatchEvent(new Event("blur"));
  assert.equal(saved, undefined, "unmounted editors must stop capturing locations");
});

function textTabHarness() {
  const source = readFileSync(new URL("../src/components/editor/shared/EditorGroupPanel.tsx", import.meta.url), "utf8")
    .replace(/^import .*;\r?$/gm, "").replace("export const EditorGroupPanel", "const EditorGroupPanel");
  const refs = new Map();
  let rendering;
  const state = {
    leftTabs: ["txt", "ts", "json", "md", "html", "svg", "http", "rest"].map(ext => ({ id: ext, path: `file.${ext}` })),
    rightTabs: [], activeLeftTabId: "txt", activeRightTabId: null, setFocusedPane() {},
  };
  state.leftTabs.push({ id: "history", path: "old.txt", revision: "abc123" },
    { id: "diff", path: "file.txt", diff: "patch" }, { id: "video", path: "video.mp4" },
    { id: "image", path: "image.png" }, { id: "web", path: "browser", browser: {} });
  const context = {
    React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
    MIRROR_HOME: "nexusdesk:mirror",
    MarkdownEditor: "MarkdownEditor", HttpEditor: "HttpEditor", BrowserEditor: "BrowserEditor",
    VideoTabPreview: "VideoTabPreview", ImageEditor: "ImageEditor",
    useRef: value => {
      if (!refs.has(rendering)) refs.set(rendering, { current: value });
      return refs.get(rendering);
    },
    useShallow: selector => selector, useDroppable: () => ({}),
    useWorkspaceStore: selector => selector(state),
    useMediaPlaybackRequest: selector => selector(null),
    isAudio: path => path.endsWith(".mp3"),
    isImage: path => /\.(png|svg)$/.test(path), isVideo: path => path.endsWith(".mp4"),
    isPreviewDocument: path => /\.(pdf|docx?|pptx?|xlsx?)$/i.test(path),
    isDatabase: path => /\.(db|sqlite|sqlite3)$/i.test(path),
    isNonLocalFilePath,
  };
  vm.runInNewContext(ts.transpile(source + "\nglobalThis.group = EditorGroupPanel; globalThis.panel = TextTabPanel;", { jsx: ts.JsxEmit.React }), context);
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten)
    : node && typeof node === "object" ? [node, ...flatten(node.children)] : [];
  return {
    state,
    notices() { return flatten(context.group({ groupId: "left" })).filter(node => node.props.role === "status"); },
    panels() { return flatten(context.group({ groupId: "left" })).filter(node => node.type === context.panel); },
    render(node) { rendering = node.props.tab.id; return context.panel(node.props); },
  };
}

test("the active non-local file shows an automatic refresh notice", () => {
  const harness = textTabHarness();
  for (const path of ["sftp://server/note.md", "ftp://server/note.md", "android://device/note.md"]) {
    harness.state.leftTabs.push({ id: path, path });
    harness.state.activeLeftTabId = path;
    assert.deepEqual(harness.notices()[0].children, ["非本地文件不支持自动更新。"]);
  }
  harness.state.activeLeftTabId = "txt";
  assert.equal(harness.notices().length, 0);
});

test("all text formats retain the same editor identity across text, media and browser tabs", () => {
  const harness = textTabHarness();
  const original = harness.panels();
  assert.deepEqual(original.map(node => node.props.tab.id), ["txt", "ts", "json", "md", "html", "svg", "http", "rest", "history", "diff"]);
  for (const tab of original) {
    harness.state.activeLeftTabId = tab.props.tab.id;
    const active = harness.panels().find(node => node.props.tab.id === tab.props.tab.id);
    const view = harness.render(active);
    assert.equal(view.props.style.visibility, "visible");
    assert.equal(view.props.inert, false);
    const editor = view.children[1].children[0];
    if (editor.type === "MarkdownEditor") assert.equal(editor.props.tabId, tab.props.tab.id);
    else assert.equal(editor.props.tab.id, tab.props.tab.id);
    for (const next of ["ts", "video", "image", "web"]) {
      harness.state.activeLeftTabId = next;
      const retained = harness.panels().find(node => node.props.tab.id === tab.props.tab.id);
      assert.equal(retained.type, active.type);
      assert.equal(retained.props.key, active.props.key);
      const hidden = harness.render(retained);
      assert.equal(hidden.children[1].children[0].type, editor.type);
      assert.equal(hidden.props.style.visibility, next === tab.props.tab.id ? "visible" : "hidden");
      assert.equal(hidden.props.style.display, next === tab.props.tab.id ? "flex" : "none");
    }
  }
  harness.state.leftTabs = harness.state.leftTabs.filter(tab => tab.id !== "txt");
  assert.equal(harness.panels().some(node => node.props.tab.id === "txt"), false);
});

test("unvisited text tabs allocate their editor only when first opened", () => {
  const harness = textTabHarness();
  const initial = harness.panels().find(node => node.props.tab.id === "json");
  assert.equal(harness.render(initial), null);
  harness.state.activeLeftTabId = "json";
  assert.ok(harness.render(harness.panels().find(node => node.props.tab.id === "json")));
  harness.state.activeLeftTabId = "txt";
  assert.ok(harness.render(harness.panels().find(node => node.props.tab.id === "json")));
});

test("source editors stay bound to their own document when the active tab changes", () => {
  const ast = ts.createSourceFile("CodeMirrorEditor.tsx", editor, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = [];
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ["activeTabId", "activeTab"].includes(node.name.getText(ast))) declarations.push(node.getText(ast));
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const state = { leftTabs: [{ id: "source", path: "source.ts", content: "original" }, { id: "other", content: "other" }], activeLeftTabId: "other" };
  const context = { tabId: "source", pane: "left", useWorkspaceStore: selector => selector(state) };
  vm.runInNewContext(declarations.map(text => `var ${text};`).join("\n"), context);
  assert.equal(context.activeTabId, "source");
  assert.equal(context.activeTab.content, "original");
});

test("source snapshots preserve a scrolled viewport even with the cursor at the start", () => {
  const ast = ts.createSourceFile("CodeMirrorEditor.tsx", editor, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let saveLocation;
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "saveLocation") saveLocation = node.getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(saveLocation, "saveLocation declaration exists");
  const positions = { left: new Map(), right: new Map() };
  const state = { rootPath: "project", leftTabs: [{ id: "code" }], rightTabs: [] };
  let persisted;
  const context = { paneLocations: positions, useWorkspaceStore: { getState: () => state },
    projectKey: value => value, writeUI: (root, key, value) => { persisted = value; } };
  vm.runInNewContext(ts.transpile(saveLocation), context);
  const snapshot = { top: 3500, left: 400 };
  context.saveLocation("left", "code", { state: { selection: { main: { anchor: 0, head: 0 } } }, scrollSnapshot: () => snapshot,
    scrollDOM: { scrollTop: 3500, scrollLeft: 400 } });
  assert.equal(positions.left.get("project:code").scroll, snapshot);
  assert.equal(positions.left.get("project:code").anchor, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(persisted)), { anchor: 0, head: 0, top: 3500, left: 400 });
});
