import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { moduleUrl, paths } from "./helpers/loadSource.mjs";

const panelSizing = await import(moduleUrl("features/workspace/utils/workspacePanelSizing.ts"));

test("music and video pages follow the active browser tab when switching in either direction", () => {
  const source = readFileSync(new URL("../src/components/editor/browser/BrowserEditor.tsx", import.meta.url), "utf8");
  const router = source.slice(source.indexOf("export function BrowserEditor"), source.indexOf("function NavigationEditor"))
    .replace("export function", "function");
  const compiled = ts.transpileModule(router, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const React = { createElement: (type, props) => ({ type, props }) };
  // 模拟已访问过的标签页，验证切换时组件及活动状态的路由。
  const useState = () => [true, () => {}];
  const useEffect = () => {};
  const render = new Function("React", "useState", "useEffect", "MUSIC_HOME", "VIDEO_HOME", "MusicEditor", "VideoEditor",
    `${compiled}\nreturn BrowserEditor;`)(React, useState, useEffect, "nexusdesk:music", "nexusdesk:video", "MusicEditor", "VideoEditor");
  const tabs = [
    { id: "music", browser: { url: "nexusdesk:music" } },
    { id: "video", browser: { url: "nexusdesk:video" } },
  ];
  for (const activeId of ["music", "video", "music", "video"]) {
    const pages = tabs.map(tab => render({ tab, active: tab.id === activeId }));
    assert.deepEqual(pages.map(page => page.type), ["MusicEditor", "VideoEditor"]);
    assert.deepEqual(pages.map(page => page.props.active), tabs.map(tab => tab.id === activeId));
  }
});

test("workspace preserves media and browser component identity when opening and closing a split", async () => {
  const state = {
    isSplitMode: false, activeLeftTabId: "video", activeRightTabId: "right-video",
    leftTabs: [{ id: "video", path: "a.mp4" }, { id: "note", path: "a.md" },
      { id: "music", path: "browser:music", browser: { url: "nexusdesk:music" } },
      { id: "website", path: "browser:website", browser: { url: "https://example.com/" } }],
    rightTabs: [{ id: "right-video", path: "b.mp4" }], setFocusedPane() {},
  };
  const bindings = {
    MIRROR_HOME: "nexusdesk:mirror", AndroidMirrorWorkspace: "AndroidMirrorWorkspace",
    OpenAIIcon: "OpenAIIcon",
    Globe: "Globe", Smartphone: "Smartphone", BrowserSettings: "BrowserSettings",
    AndroidConnectionSettings: "AndroidConnectionSettings", NavigationSyncSettings: "NavigationSyncSettings",
    React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
    DialogShell: "DialogShell", TerminalSettings: "TerminalSettings", FileFormatStatusBar: "FileFormatStatusBar",
    useEffect() {}, useLayoutEffect() {}, useRef: () => ({ current: null }), useState: () => [null, () => {}],
    useIsResizing: () => false, usePanelRef: () => ({ current: null }),
    ...panelSizing,
    useDroppable: () => ({}), useSensor() {}, useSensors() {},
    useLayoutStore: () => ({}), useWorkspaceStore: selector => selector ? selector(state) : state,
    useShallow: selector => selector,
    useMediaPlaybackRequest: selector => selector(null),
    isAudio: path => path.endsWith(".mp3"),
    isVideo: path => path.endsWith(".mp4"),
    isImage: () => false,
    isNonLocalFilePath: paths.isNonLocalFilePath,
    Dialog: Object.fromEntries(["Root", "Portal", "Overlay", "Content", "Title", "Close", "Description"].map(name => [name, `Dialog.${name}`])),
  };
  for (const name of ["Bot", "Cloud", "Mic", "Package", "Terminal", "Panel", "Group", "Separator", "DndContext", "PointerSensor", "closestCenter", "DragOverlay", "Sidebar", "BottomPanel", "EditorTabs", "TabUI", "MarkdownEditor", "RelationalView", "VideoTabPreview", "BrowserEditor", "WindowTitleBar", "ActivityBar", "GitSettings", "CodexSettings", "SpeechRecognitionSettings", "SoftwareSettings", "GitBranch", "X", "Settings2"]) bindings[name] = name;
  globalThis.__workspaceVideoTest = bindings;
  const load = async path => {
    const source = readFileSync(new URL(path, import.meta.url), "utf8").replace(/^import .*;\r?$/gm, "");
    const compiled = ts.transpileModule(`const { ${Object.keys(bindings).join(", ")} } = globalThis.__workspaceVideoTest;\n${source}`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React } }).outputText;
    return import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  };
  const { EditorGroupPanel } = await load("../src/components/editor/shared/EditorGroupPanel.tsx");
  bindings.EditorGroupPanel = EditorGroupPanel;
  const { Workspace } = await load("../src/components/layout/Workspace.tsx");
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === "object" ? [node, ...flatten(node.children)] : [];
  // React 仅在实例及其每个祖先的类型、键或位置
  // 都在协调过程中保持一致时保留实例，仅标签页键稳定还不够。
  const identityPath = (node, matches, path = []) => {
    if (!node || typeof node !== "object") return undefined;
    if (matches(node)) return path;
    const children = (node.children ?? []).flat(Infinity);
    for (const [index, child] of children.entries()) {
      const result = identityPath(child, matches, [...path, [child?.type, child?.props?.key ?? index]]);
      if (result) return result;
    }
  };
  let originalLeftPath;
  let originalBrowserPaths;
  for (const split of [false, true, false, true]) {
    state.isSplitMode = split;
    const workspace = Workspace({ fullscreen: false, onToggleFullscreen() {} });
    const groups = flatten(workspace).filter(node => node.type === EditorGroupPanel);
    assert.deepEqual(groups.map(node => node.props.groupId), split ? ["left", "right"] : ["left"]);
    const leftPath = identityPath(workspace, node => node.type === EditorGroupPanel && node.props.groupId === "left");
    assert.ok(leftPath);
    originalLeftPath ??= leftPath;
    assert.deepEqual(leftPath, originalLeftPath, "split toggles must preserve every ancestor of the playing media");
    const leftTree = EditorGroupPanel({ groupId: "left" });
    const browserPaths = ["music", "website"].map(id => identityPath(leftTree, node => node.type === "BrowserEditor" && node.props.tab.id === id));
    assert.ok(browserPaths.every(Boolean));
    originalBrowserPaths ??= browserPaths;
    assert.deepEqual(browserPaths, originalBrowserPaths);
    const renderLeft = () => flatten(EditorGroupPanel({ groupId: "left" }));
    state.activeLeftTabId = "video";
    const before = renderLeft().find(node => node.type === "VideoTabPreview");
    assert.equal(before.props.active, true);
    state.activeLeftTabId = "note";
    const after = renderLeft().find(node => node.type === "VideoTabPreview");
    assert.equal(after.props.key, before.props.key);
    assert.equal(after.props.active, false);
    assert.equal(after.props.tab, before.props.tab);
    state.activeLeftTabId = "video";
    assert.equal(renderLeft().find(node => node.type === "VideoTabPreview").props.active, true);
  }
  state.leftTabs = state.leftTabs.filter(tab => tab.id !== "video");
  assert.equal(flatten(EditorGroupPanel({ groupId: "left" })).some(node => node.type === "VideoTabPreview"), false);
  delete globalThis.__workspaceVideoTest;
});
