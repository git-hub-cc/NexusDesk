import { isRecord } from "@/utils/jsonTypes";
import { parentPath, samePath } from "@/utils/paths";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { invoke } from "@tauri-apps/api/core";
import { openNativePopup } from "@/utils/nativePopup";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Compartment, EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
import { editorHighlighting, httpHighlightPlugin, languageForPath } from "./syntaxHighlight";
import { Decoration, EditorView, WidgetType, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, highlightActiveLine, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentMore, indentLess, insertBlankLine, copyLineDown, deleteLine, moveLineUp, moveLineDown, toggleComment, redo, selectAll } from "@codemirror/commands";
import { search, searchKeymap, openSearchPanel } from "@codemirror/search";
import * as ContextMenu from "@/utils/nativeMenu";
import { Heading2, Bold, Italic, Code, Quote, Link as LinkIcon, Image as ImageIcon, Minus, Table as TableIcon, Video as VideoIcon, Globe, Send } from "lucide-react";
import { flushEditorContent, hasPendingEditorContent, queueEditorContent, useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { createLinkWire, fileHeadings, headingAt, highlightLinkTarget, linkEditors, linkTargetDecoration, relativeNotePath } from "../markdown/dragLink";
import { InsertTableDialog } from "../markdown/InsertTableDialog";
import { fsApi } from "@/utils/api";
import { assetMarkdown } from "@/utils/assets";
import { wikiLinkRange } from "../markdown/wikiLink";
import { wikiLinkCompletion } from "../markdown/wikiLinkCompletion";
import { createLinkDirectoryHover } from "@/features/files/utils/linkDirectoryTarget";
import { expandSelection } from "./expandSelection";
import { formatCode } from "./formatCode";
import { syncEditorContent, visualDraft } from "./syncEditorContent";
import { useGraphData } from "@/hooks/useGraphData";
import { readUI, writeUI, projectKey } from "@/utils/uiPersistence";
import { getSpeechTarget, setSpeechTarget } from "@/features/speech/utils/speechTarget";
import { curlToHttp } from "@/features/http/utils/curlToHttp";
import { markdownSourceLinks } from "../markdown/markdownSourceLinks";
import { javaDefinitionPlugin } from "./javaDefinition";

class SharedNodeCountWidget extends WidgetType {
  constructor(readonly count: number) { super(); }
  toDOM() { const span = document.createElement("span"); span.className = "cm-shared-node-count"; span.textContent = ` ×${this.count}`; return span; }
  eq(other: SharedNodeCountWidget) { return other.count === this.count; }
  ignoreEvent(event: Event) { return event.type !== "dblclick"; }
}
const setSharedNodeCounts = StateEffect.define<Map<string, number>>();
const sharedNodeCounts = StateField.define({
  create: () => Decoration.none,
  update(decorations, transaction) {
    decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(setSharedNodeCounts)) {
      const ranges = [];
      for (let line = 1; line <= transaction.state.doc.lines; line++) {
        const item = transaction.state.doc.line(line);
        const count = effect.value.get(item.text.trim());
        if (count && count > 1) ranges.push(Decoration.widget({ widget: new SharedNodeCountWidget(count), side: 1 }).range(item.to));
      }
      decorations = Decoration.set(ranges);
    }
    return decorations;
  },
  provide: field => EditorView.decorations.from(field),
});

function linkRangeAt(state: EditorState) {
  const selection = state.selection.main;
  const line = state.doc.lineAt(selection.from);
  if (selection.to > line.to) return null;
  const range = wikiLinkRange(line.text, selection.from - line.from, selection.to - line.from);
  return range ? { ...range, from: line.from + range.from, to: line.from + range.to } : null;
}

interface CodeMirrorEditorProps {
  tabId: string;
  navigationEnabled?: boolean;
  pane: "left" | "right";
}

type EditorLocation = {
  anchor: number;
  head: number;
  scroll: ReturnType<EditorView["scrollSnapshot"]>;
};
// 媒体或浏览器标签页会卸载源码编辑器，需保存已打开标签页的位置。
const paneLocations = { left: new Map<string, EditorLocation>(), right: new Map<string, EditorLocation>() };
function saveLocation(pane: "left" | "right", id: string | null | undefined, view: EditorView, root = useWorkspaceStore.getState().rootPath) {
  if (!id || !root) return;
  const key = `${projectKey(root)}:${id}`;
  if (paneLocations[pane].size > 500) paneLocations[pane].delete(paneLocations[pane].keys().next().value!);
  paneLocations[pane].set(key, {
    anchor: view.state.selection.main.anchor,
    head: view.state.selection.main.head,
    scroll: view.scrollSnapshot(),
  });
  writeUI(root, `editor:${pane}:${id}`, {
    anchor: view.state.selection.main.anchor, head: view.state.selection.main.head,
    top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft,
  });
}

function httpPasteChanges(state: EditorState, text: string) {
  const converted = curlToHttp(text);
  const content = converted ?? text;
  const firstLine = content.split(/\r\n?|\n/).find(line => {
    const trimmed = line.trimStart();
    return trimmed.startsWith("###") || (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("//"));
  })?.trimStart() ?? "";
  const hasTitle = firstLine.startsWith("###");
  const hasMethod = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|TRACE)\s+\S/i.test(firstLine);
  if (converted === null && !hasTitle && !hasMethod && !/^https?:\/\/\S+\s*$/i.test(firstLine)) return null;

  return state.changeByRange(range => {
    const startLine = state.doc.lineAt(range.from);
    const endLine = state.doc.lineAt(range.to);
    const startsOnNewLine = range.from === startLine.from;
    const canStartAfterLine = range.from === startLine.to && (converted !== null || hasMethod || hasTitle);
    let insert = content;
    if (startsOnNewLine || canStartAfterLine) {
      const followsTitle = startsOnNewLine && startLine.number > 1 && state.doc.line(startLine.number - 1).text.startsWith("###");
      if (!hasTitle && !followsTitle) insert = `### 新请求\n${insert}`;
      if (!startsOnNewLine) insert = `\n${insert}`;
      if (range.to < endLine.to && !/[\r\n]$/.test(insert)) insert += "\n";
    }
    const inserted = state.toText(insert);
    return { changes: { from: range.from, to: range.to, insert: inserted }, range: EditorSelection.cursor(range.from + inserted.length) };
  });
}

function editorFileInput({
  getTab, getView, importFiles, reportError,
}: {
  getTab: () => Tab | undefined;
  getView: () => EditorView | null;
  importFiles: (files: File[], paths?: string[]) => Promise<void>;
  reportError: (message: string) => void;
}) {
  const isMarkdown = () => /\.(md|markdown|mdown|mkd)$/i.test(getTab()?.path ?? "");
  return EditorView.domEventHandlers({
    paste: (event, view) => {
      if (/\.(http|rest)$/i.test(getTab()?.path ?? "") && getView() === view && !view.state.readOnly) {
        const changes = httpPasteChanges(view.state, event.clipboardData?.getData("text/plain") ?? "");
        if (changes) {
          event.preventDefault();
          view.dispatch({ ...changes, userEvent: "input.paste", scrollIntoView: true });
          return true;
        }
      }
      if (!isMarkdown()) return false;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) { event.preventDefault(); void importFiles(files); return true; }
      const text = event.clipboardData?.getData("text/plain") ?? "";
      const id = getTab()?.id;
      event.preventDefault();
      const pasteText = () => {
        if (text && getView() === view && getTab()?.id === id) {
          view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.paste", scrollIntoView: true });
        }
      };
      void fsApi.readFileClipboard().then(data => {
        if (data.paths.length && getTab()?.id === id) return importFiles([], data.paths);
        pasteText();
      }).catch(error => { if (text) pasteText(); else reportError(String(error)); });
      return true;
    },
    dragover: (event) => {
      if (isMarkdown() && event.dataTransfer?.types.some(type => ["Files", "application/x-nexusdesk-file", "application/x-nexusdesk-logical-file"].includes(type))) { event.preventDefault(); return true; }
      return false;
    },
    drop: (event) => {
      if (!isMarkdown()) return false;
      const path = event.dataTransfer?.getData("application/x-nexusdesk-file") || event.dataTransfer?.getData("application/x-nexusdesk-logical-file");
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!path && !files.length) return false;
      event.preventDefault(); event.stopPropagation();
      void (path ? importFiles([], [path]) : importFiles(files)); return true;
    },
  });
}

function trackEditorLocation(
  view: EditorView,
  pane: CodeMirrorEditorProps["pane"],
  getPreviousTabId: () => string | undefined,
  getCurrentTabId: () => string | undefined,
) {
  const locationRoot = useWorkspaceStore.getState().rootPath;
  // 在 React 隐藏或替换 DOM 前捕获即将离开的文档状态。
  const unsubscribeLocation = useWorkspaceStore.subscribe((state, previous) => {
    const activeId = pane === "left" ? state.activeLeftTabId : state.activeRightTabId;
    const previousId = pane === "left" ? previous.activeLeftTabId : previous.activeRightTabId;
    if ((activeId !== previousId || state.rootPath !== previous.rootPath) && previousId === getPreviousTabId()) saveLocation(pane, getPreviousTabId(), view, previous.rootPath);
  });
  const snapshotLocation = () => saveLocation(pane, getPreviousTabId(), view, locationRoot);
  const trackLocation = () => {
    if (getPreviousTabId() === getCurrentTabId()) snapshotLocation();
  };
  view.scrollDOM.addEventListener("scroll", trackLocation, { passive: true });
  window.addEventListener("nexusdesk-snapshot-ui", snapshotLocation);
  window.addEventListener("blur", snapshotLocation);

  return () => {
    unsubscribeLocation();
    view.scrollDOM.removeEventListener("scroll", trackLocation);
    window.removeEventListener("nexusdesk-snapshot-ui", snapshotLocation);
    window.removeEventListener("blur", snapshotLocation);
    snapshotLocation();
  };
}

const CodeMirrorEditorImpl: React.FC<CodeMirrorEditorProps> = ({ pane, tabId, navigationEnabled = true }) => {
  const initializeEditorRef = useRef<((host: HTMLDivElement) => (() => void) | undefined) | null>(null);
  const attachEditor = useCallback((host: HTMLDivElement | null) => {
    if (host) return initializeEditorRef.current?.(host);
  }, []);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const httpHighlightCompartment = useRef(new Compartment());
  const locationsRef = useRef(paneLocations[pane]);

  const activeTabId = tabId;
  const activeTab = useWorkspaceStore(state => (pane === "left" ? state.leftTabs : state.rightTabs).find(tab => tab.id === tabId));
  const previousTabId = useRef(activeTabId);
  const setFocusedPane = useWorkspaceStore(state => state.setFocusedPane);
  const pushNavLocation = useWorkspaceStore(state => state.pushNavLocation);
  const editorJump = useWorkspaceStore(state => state.editorJump);
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const syncingContent = useRef(false);
  const composing = useRef(false);
  // editorJump 产生的选区变化属于程序导航，不应再次写入导航历史。
  const programmaticSelection = useRef(false);
  const pendingCompositionFlush = useRef(false);
  const tabRef = useRef(activeTab);
  tabRef.current = activeTab;
  const navigationEnabledRef = useRef(navigationEnabled);
  navigationEnabledRef.current = navigationEnabled;
  const [linkReady, setLinkReady] = useState(false);
  const [editingLink, setEditingLink] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [tableDialogOpen, setTableDialogOpen] = useState(false);
  const [assetError, setAssetError] = useState("");
  const [initializationError, setInitializationError] = useState("");
  const [compositionRevision, setCompositionRevision] = useState(0);
  const { counts: sharedCounts } = useGraphData(/\.tree$/i.test(activeTab?.path ?? ""));
  const importing = useRef(false);
  const isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(activeTab?.path ?? "");
  const isHttp = /\.(http|rest)$/i.test(activeTab?.path ?? "");

  useEffect(() => () => {
    const target = getSpeechTarget();
    if (target?.kind === "editor" && target.pane === pane) setSpeechTarget(null);
  }, [pane]);


  const importFiles = async (files: File[], paths: string[] = []) => {
    const tab = tabRef.current;
    const view = viewRef.current;
    if (!tab || !view || importing.current) return;
    importing.current = true;
    setAssetError("");
    const links: string[] = [];
    try {
      for (const sourcePath of paths) links.push(assetMarkdown(await fsApi.importAsset(tab.path, { sourcePath })));
      for (const file of files) links.push(assetMarkdown(await fsApi.importAsset(tab.path, {
        name: file.name || `asset-${Date.now()}.${file.type.split('/')[1] || 'bin'}`, bytes: Array.from(new Uint8Array(await file.arrayBuffer())),
      })));
    } catch (error) { setAssetError(`导入资源失败：${String(error)}`); }
    finally {
      if (links.length && tabRef.current?.id === tab.id && viewRef.current === view) {
        const selection = view.state.selection.main;
        const insert = links.join("\n");
        view.dispatch({ changes: { from: selection.from, to: selection.to, insert }, selection: { anchor: selection.from + insert.length }, userEvent: "input.paste" });
      } else if (links.length) setAssetError("资源已保存到 .asset；文档已切换，请重新插入链接。");
      importing.current = false;
      await useWorkspaceStore.getState().loadDirectory(parentPath(tab.path), false, true);
    }
  };
  const cancelDrag = useRef<(() => void) | null>(null);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setSharedNodeCounts.of(/\.tree$/i.test(activeTab?.path ?? "") ? sharedCounts : new Map()) });
  }, [sharedCounts, activeTabId, activeTab?.content, activeTab?.path]);

  const startLinkDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    const source = viewRef.current;
    const sourceTab = tabRef.current;
    if (!source || !sourceTab || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const range = linkRangeAt(source.state);
    if (!range) return;
    cancelDrag.current?.();
    const originalDoc = source.state.doc;
    const bounds = event.currentTarget.getBoundingClientRect();
    const wire = createLinkWire(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    const pointerId = event.pointerId;
    const directoryHover = createLinkDirectoryHover();
    let target: { view: EditorView; from: number; title: string; path: string } | null = null;
    let fileTarget: { path: string; title?: string } | null = null;
    let hoveredFile: HTMLElement | null = null;
    const clearFile = () => {
      hoveredFile?.classList.remove("cm-link-target");
      hoveredFile = null;
      fileTarget = null;
    };
    const hoverFile = (row: HTMLElement) => {
      clearFile();
      hoveredFile = row;
      fileTarget = { path: row.dataset.linkFile! };
      row.classList.add("cm-link-target");
    };
    setDragging(true);
    const clearTarget = () => {
      if (target && linkEditors.has(target.view)) target.view.dispatch({ effects: highlightLinkTarget.of(null) });
      target = null;
    };
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      wire.update(pointer.clientX, pointer.clientY);
      clearTarget();
      const element = document.elementFromPoint(pointer.clientX, pointer.clientY);
      directoryHover.update(element, pointer.clientX, pointer.clientY);
      const file = element?.closest<HTMLElement>("[data-link-file]");
      if (file) {
        if (file !== hoveredFile) hoverFile(file);
        fileTarget = { path: file.dataset.linkFile! };
        wire.update(pointer.clientX, pointer.clientY, true);
        return;
      }
      clearFile();
      if (!element) return;
      for (const [view, getTab] of linkEditors) {
        if (!view.dom.contains(element)) continue;
        const tab = getTab();
        const position = view.posAtCoords({ x: pointer.clientX, y: pointer.clientY });
        const heading = position === null ? null : headingAt(view, position);
        if (tab && heading) {
          target = { view, ...heading, path: tab.path };
          view.dispatch({ effects: highlightLinkTarget.of(heading.from) });
          const coords = view.coordsAtPos(heading.from);
          if (coords) wire.update(coords.left, (coords.top + coords.bottom) / 2, true);
        }
      }
    };
    const cleanup = () => {
      directoryHover.clear();
      unsubscribeProject();
      wire.remove();
      clearTarget();
      clearFile();
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cleanup);
      cancelDrag.current = null;
    };
    const finish = async (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      move(pointer);
      const destination = fileTarget ?? target;
      cleanup();
      if (!destination || tabRef.current?.id !== sourceTab.id || source.state.doc !== originalDoc) return;
      if (destination.title === undefined) {
        try {
          const state = useWorkspaceStore.getState();
          const content = [...state.leftTabs, ...state.rightTabs].find(tab => samePath(tab.path, destination.path))?.content ?? await fsApi.readFile(destination.path);
          const headings = fileHeadings(content);
          if (headings.length) {
            const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
            const selected = await new Promise<number | null>(resolve => {
              let chosen = false;
              void openNativePopup(`<button data-action="file">链接到整个文件</button>` + headings.map((heading, index) => `<button data-action="${index}">${escapeHtml(heading.title)}</button>`).join(""), pointer.clientX, pointer.clientY, 280, id => { chosen = true; resolve(id === "file" ? -1 : Number(id)); }, () => { if (!chosen) resolve(null); });
            });
            if (selected === null) return;
            if (selected >= 0) destination.title = headings[selected]?.title;
          }
        } catch { /* 目标不可读时，仍可使用指向整个文件的链接。 */ }
      }
      if (tabRef.current?.id !== sourceTab.id || source.state.doc !== originalDoc) return;
      const path = destination.path === sourceTab.path && destination.title !== undefined ? "" : relativeNotePath(sourceTab.path, destination.path);
      const escapeTarget = (text: string) => text.replace(/\[/g, "&#91;").replace(/\]/g, "&#93;").replace(/\|/g, "&#124;");
      const insert = `[[${escapeTarget(path)}${destination.title === undefined ? "" : `#${escapeTarget(destination.title)}`}${range.alias}]]`;
      source.dispatch({ changes: { from: range.from, to: range.to, insert }, selection: { anchor: range.from + insert.length }, userEvent: "input" });
      setLinkReady(false);
      source.focus();
    };
    const escape = (key: KeyboardEvent) => { if (key.key === "Escape") { key.preventDefault(); cleanup(); } };
    cancelDrag.current = cleanup;
    const unsubscribeProject = useWorkspaceStore.subscribe((state, previous) => {
      if (state.rootPath !== previous.rootPath) cleanup();
    });
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cleanup);
  };

  const insertMarkdown = (before: string, after: string, placeholder: string) => {
    const view = viewRef.current;
    if (!view) return;
    const { state } = view;
    const selection = state.selection.main;
    const selectedText = state.sliceDoc(selection.from, selection.to);
    const textToInsert = selectedText || placeholder;
    const insert = `${before}${textToInsert}${after}`;

    view.dispatch({
      changes: { from: selection.from, to: selection.to, insert },
      selection: {
        anchor: selection.from + before.length,
        head: selection.from + before.length + textToInsert.length
      },
      userEvent: "input"
    });
    view.focus();
  };

  const insertHttpTemplate = (method: "GET" | "POST" | "IMAGE_EDIT") => {
    const view = viewRef.current;
    if (!view) return;
    const selection = view.state.selection.main;
    const template = method === "GET"
      ? "### GET 请求\nGET https://example.com\n\n"
      : method === "POST"
        ? "### POST 请求\nPOST https://example.com\nContent-Type: application/json\n\n{}\n"
        : "### 图片编辑 POST 请求\nPOST https://api.example.com/v1/images/edits\nAuthorization: Bearer YOUR_API_KEY\nUser-Agent: HTTP Client\nAccept: application/json\nContent-Type: multipart/form-data; boundary=ImageEditBoundary\n\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"model\"\n\nYOUR_IMAGE_MODEL\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"prompt\"\n\n在此填写图片编辑提示词。\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"size\"\n\n1024x1024\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"n\"\n\n1\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"response_format\"\n\nurl\n--ImageEditBoundary\nContent-Disposition: form-data; name=\"image\"; filename=\"input.jpg\"\nContent-Type: image/jpeg\n\n< ./input.jpg\n--ImageEditBoundary--\n";
    const urlStart = template.indexOf("https://example.com") >= 0 ? template.indexOf("https://example.com") : template.indexOf("https://api.example.com");
    const urlLength = method === "IMAGE_EDIT" ? "https://api.example.com/v1/images/edits".length : "https://example.com".length;
    const from = selection.from;
    view.dispatch({
      changes: { from, to: selection.to, insert: template },
      selection: { anchor: from + urlStart, head: from + urlStart + urlLength },
      userEvent: "input",
    });
    view.focus();
  };

  const handleInsertTable = (rows: number, cols: number) => {
    const view = viewRef.current;
    if (!view) return;
    let table = "\n";
    for (let i = 0; i < cols; i++) table += `| 列 ${i + 1} `;
    table += "|\n";
    for (let i = 0; i < cols; i++) table += "| --- ";
    table += "|\n";
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < cols; i++) table += "|     ";
      table += "|\n";
    }
    const { state } = view;
    const selection = state.selection.main;
    view.dispatch({
      changes: { from: selection.from, to: selection.to, insert: table },
      selection: { anchor: selection.from + table.length },
      userEvent: "input"
    });
    view.focus();
  };

  // 宿主挂载时立即初始化，以便父组件在副作用中连接预览滚动。
  initializeEditorRef.current = editorHost => {
    let compositionTimer: ReturnType<typeof setTimeout> | undefined;
    let compositionStartDoc: EditorState["doc"] | undefined;
    let compositionReloadToken: number | undefined;
    const updateLinkState = (state: EditorState) => {
      const range = linkRangeAt(state);
      setLinkReady(range !== null);
      setEditingLink(range?.existing ?? false);
    };
    const createState = () => EditorState.create({
      doc: activeTab?.content || "",
      extensions: [
        EditorState.readOnly.of(isSnapshot || !!activeTab?.readOnly), EditorView.editable.of(!isSnapshot && !activeTab?.readOnly),
        // 不可编辑内容需要显式设置 Tab 停靠点，才能接收键盘命令。
        EditorView.contentAttributes.of(isSnapshot || activeTab?.readOnly ? { tabindex: "0" } : {}),
        editorHighlighting,
        languageCompartment.current.of([]),
        httpHighlightCompartment.current.of(isHttp ? httpHighlightPlugin : []),
        sharedNodeCounts,
        markdownSourceLinks(() => navigationEnabledRef.current && /\.(md|markdown|mdown|mkd)$/i.test(tabRef.current?.path ?? ""), pane, setAssetError),
        javaDefinitionPlugin(pane),
        linkTargetDecoration,
        wikiLinkCompletion(() => tabRef.current?.path),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        rectangularSelection(),
        highlightActiveLine(),
        search({ top: true }),
        EditorState.phrases.of({
          "next": "下一个",
          "previous": "上一个",
          "all": "全部",
          "match case": "区分大小写",
          "regexp": "正则表达式",
          "by word": "全词匹配",
          "replace": "替换",
          "replace all": "全部替换",
          "close": "关闭",
          "Find": "查找",
          "Replace": "替换为"
        }),
        keymap.of([
          { key: "Mod-d", run: copyLineDown, preventDefault: true },
          { key: "Mod-a", run: selectAll, preventDefault: true },
          { key: "Mod-c", run: view => {
            if (!isSnapshot) return false;
            const text = view.state.selection.ranges.map(range => view.state.sliceDoc(range.from, range.to)).join("\n");
            if (text) void invoke("write_text_clipboard", { text }).catch(error => setAssetError(String(error)));
            return true;
          }, preventDefault: isSnapshot },
          { key: "Ctrl-Alt-l", preventDefault: true, run: view => {
            const tab = tabRef.current;
            if (import.meta.env.APP_DEBUG) console.info("[format-chain] shortcut", { tabId: tab?.id ?? null, path: tab?.path ?? null, docLength: view.state.doc.length, selectionFrom: view.state.selection.main.from, selectionTo: view.state.selection.main.to });
            if (tab) void formatCode(view, tab.path, () => viewRef.current === view && tabRef.current?.id === tab.id)
              .catch(error => { console.error("[format-chain] command failed", { path: tab.path, error: String(error) }); setAssetError(`格式化失败：${error instanceof Error ? error.message : String(error)}`); });
            return true;
          } },
          { key: "Mod-w", run: expandSelection, preventDefault: true },
          { key: "Shift-Enter", run: insertBlankLine },
          { key: "Tab", run: indentMore },
          { key: "Shift-Tab", run: indentLess },
          { key: "Mod-f", run: openSearchPanel },
          { key: "Mod-Shift-z", run: redo },
          ...searchKeymap,
          { key: "Mod-y", run: deleteLine },
          { key: "Ctrl-Shift-ArrowUp", run: moveLineUp, preventDefault: true },
          { key: "Ctrl-Shift-ArrowDown", run: moveLineDown, preventDefault: true },
          { key: "Alt-Shift-ArrowUp", run: moveLineUp },
          { key: "Alt-Shift-ArrowDown", run: moveLineDown },
          { key: "Mod-/", run: toggleComment },
          {
            key: "Alt-Enter",
            run: (view) => {
              const { state } = view;
              const pos = state.selection.main.head;
              const currentLine = state.doc.lineAt(pos);

              const isListLine = (text: string) => {
                if (/^\s*$/.test(text)) return true;
                if (/^\s*\d+\.(?:\s|$)/.test(text)) return true;
                if (/^\s*[-*+](?:\s|$)/.test(text)) return true;
                if (/^\s+/.test(text)) return true;
                return false;
              };

              if (!isListLine(currentLine.text)) return false;

              let startLine = currentLine.number;
              while (startLine > 1) {
                if (!isListLine(state.doc.line(startLine - 1).text)) break;
                startLine--;
              }

              let endLine = currentLine.number;
              while (endLine < state.doc.lines) {
                if (!isListLine(state.doc.line(endLine + 1).text)) break;
                endLine++;
              }

              const changes = [];
              const counters: Record<number, number> = {};
              let hasOrderedList = false;

              for (let i = startLine; i <= endLine; i++) {
                const line = state.doc.line(i);
                const text = line.text;
                const match = text.match(/^(\s*)\d+\.(\s+.*)?$/);

                if (match) {
                  hasOrderedList = true;
                  const indent = match[1].length;
                  for (const key in counters) {
                    if (parseInt(key) > indent) delete counters[key];
                  }
                  counters[indent] = (counters[indent] || 0) + 1;
                  const newText = match[1] + counters[indent] + "." + (match[2] || "");
                  if (newText !== text) {
                    changes.push({ from: line.from, to: line.to, insert: newText });
                  }
                } else if (/^\s*[-*+](?:\s|$)/.test(text)) {
                  const indent = text.match(/^(\s*)/)![1].length;
                  for (const key in counters) {
                    if (parseInt(key) > indent) delete counters[key];
                  }
                }
              }

              if (!hasOrderedList) return false;

              if (changes.length > 0) {
                view.dispatch({ changes, userEvent: "input" });
              }
              return true;
            }
          },
          {
            key: "Mod-b",
            run: (view) => {
              const state = view.state;
              const pos = state.selection.main.head;
              const line = state.doc.lineAt(pos);

              const linkRegex = /\[\[([^\]]+)\]\]/g;
              let match;
              while ((match = linkRegex.exec(line.text)) !== null) {
                const start = line.from + match.index;
                const end = start + match[0].length;
                if (pos >= start && pos <= end) {
                  const linkTarget = match[1].split('#')[0];
                  if (linkTarget) {
                    const currentPath = tabRef.current?.path || "";
                    const targetPath = currentPath.replace(/[/\\][^/\\]+$/, "") + "/" + linkTarget;

                    useWorkspaceStore.getState().openTab({
                      id: targetPath, path: targetPath, title: linkTarget, isDirty: false
                    });
                    return true;
                  }
                }
              }
              return false;
            }
          },
          {
            key: "Enter",
            run: (view) => {
              const { state } = view;
              const selection = state.selection.main;
              if (!selection.empty) return false;
              const line = state.doc.lineAt(selection.head);
              const match = line.text.match(/^(\s*)([-*+]|\d+\.|- \[[ x]\])\s+(.*)$/);
              if (match) {
                const [_, indent, marker, content] = match;
                if (!content.trim()) {
                  view.dispatch({
                    changes: { from: line.from, to: line.to },
                    selection: { anchor: line.from }
                  });
                  return true;
                }
                let nextMarker = marker;
                if (/^\d+\./.test(marker)) {
                  nextMarker = `${parseInt(marker, 10) + 1}.`;
                } else if (marker === "- [x]" || marker === "- [ ]") {
                  nextMarker = "- [ ]";
                }
                view.dispatch({
                  changes: { from: selection.head, insert: `\n${indent}${nextMarker} ` },
                  selection: { anchor: selection.head + 1 + indent.length + nextMarker.length + 1 }
                });
                return true;
              }
              return false;
            }
          },
          { key: "Escape", run: () => { cancelDrag.current?.(); setLinkReady(false); return false; } },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          // 连续调节时只同步可见源码，手势结束后再提交工作区。
          if (update.transactions.some(tr => tr.annotation(visualDraft))) return;
          // 输入法组字提交前，IME 事务由 CodeMirror 管理。
          // 避免为中间文本更新 React 状态和导航 Store。
          if (composing.current || update.view.composing || compositionTimer !== undefined) return;
          if (update.docChanged || update.selectionSet) {
            updateLinkState(update.state);
          }
          if (update.docChanged && activeTabIdRef.current && !syncingContent.current && !composing.current && !update.view.composing) {
            queueEditorContent(activeTabIdRef.current, update.state.doc, pane, {
              before: update.startState.doc, changes: update.changes,
            });
          }
          if (!programmaticSelection.current && update.selectionSet && update.transactions.some(tr => tr.isUserEvent("select") || tr.isUserEvent("input"))) {
            saveLocation(pane, activeTabIdRef.current, update.view);
            const pos = update.state.selection.main.head;
            if (tabRef.current?.path) {
              pushNavLocation(tabRef.current.path, pos);
            }
          }
        }),
        editorFileInput({
          getTab: () => tabRef.current,
          getView: () => viewRef.current,
          importFiles,
          reportError: setAssetError,
        }),
        EditorView.domEventHandlers({
          compositionstart: (_event, view) => {
            const consecutive = compositionTimer !== undefined;
            clearTimeout(compositionTimer);
            compositionTimer = undefined;
            if (consecutive) {
              const state = useWorkspaceStore.getState();
              const tabs = pane === "left" ? state.leftTabs : state.rightTabs;
              const latestTab = tabs.find(tab => tab.id === activeTabIdRef.current);
              if (latestTab && latestTab.reloadToken !== compositionReloadToken) {
                syncEditorContent(view, latestTab.content ?? "", syncingContent, true);
                compositionStartDoc = view.state.doc;
                compositionReloadToken = latestTab.reloadToken;
              }
            } else if (!composing.current) {
              compositionStartDoc = view.state.doc;
              compositionReloadToken = tabRef.current?.reloadToken;
            }
            composing.current = true;
            return false;
          },
          compositionend: (_event, view) => {
            const id = activeTabIdRef.current;
            const path = tabRef.current?.path;
            const tabId = tabRef.current?.id;
            // 等 CodeMirror 处理最终组字或输入事件后再读取。
            clearTimeout(compositionTimer);
            compositionTimer = setTimeout(() => {
              compositionTimer = undefined;
              composing.current = false;
              setCompositionRevision(revision => revision + 1);
              if (viewRef.current !== view || id !== activeTabIdRef.current ||
                  tabId !== tabRef.current?.id || path !== tabRef.current?.path) return;
              const state = useWorkspaceStore.getState();
              const latestTab = (pane === "left" ? state.leftTabs : state.rightTabs).find(tab => tab.id === id);
              updateLinkState(view.state);
              if (id && !syncingContent.current && latestTab?.reloadToken === compositionReloadToken &&
                  compositionStartDoc && !view.state.doc.eq(compositionStartDoc)) {
                queueEditorContent(id, view.state.doc, pane);
              }
              if (path) pushNavLocation(path, view.state.selection.main.head);
              if (pendingCompositionFlush.current) {
                pendingCompositionFlush.current = false;
                flushEditorContent();
              }
            }, 0);
            return false;
          },
          dblclick: (event, view) => {
            if (!(event.target instanceof Element) || !event.target.closest(".cm-line")) return false;
            const path = tabRef.current?.path;
            if (!path || !/\.tree$/i.test(path)) return false;
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos !== null) {
              const line = view.state.doc.lineAt(pos);
              if (!line.text.split("//", 1)[0].trim()) return false;
              flushEditorContent();
              useWorkspaceStore.getState().locateGraph(path, line.number, pane);
              event.preventDefault();
              return true;
            }
            return false;
          },
          click: (_event, view) => {
            if (!composing.current && !view.composing && compositionTimer === undefined) updateLinkState(view.state);
            return false;
          },
          blur: () => {
            if (composing.current || compositionTimer !== undefined) pendingCompositionFlush.current = true;
            else flushEditorContent();
          },
          focusin: (event) => {
            const target = event.target as HTMLElement;
            if (target && target.tagName === "INPUT" && target.closest(".cm-search")) {
              target.setAttribute("autocomplete", "off");
            }
          },
          focus: () => {
            setFocusedPane(pane);
          }
        }),
        EditorView.theme({
          // 保持 CodeMirror 面板和提示框位于应用对话框下方。
          "&": { height: "100%", isolation: "isolate", backgroundColor: "var(--ide-bg)", color: "var(--ide-fg)" },
          ".cm-scroller": { cursor: "default" },
          ".cm-content": { cursor: "var(--ide-text-pointer)" },
          ".cm-gutters": { backgroundColor: "var(--ide-bg)", color: "var(--ide-text-subtle)", border: "none" },
          ".cm-activeLineGutter": { backgroundColor: "var(--ide-selection-inactive)" },
          ".cm-activeLine": { backgroundColor: "var(--ide-hover)" },
          ".cm-cursor": { borderLeftColor: "var(--ide-fg)" },
          ".cm-tooltip-autocomplete": { backgroundColor: "var(--ide-panel-bg)", color: "var(--ide-fg)", border: "1px solid var(--ide-panel-border)" },
          ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--ide-accent)", color: "var(--ide-text-on-accent)" },
          ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
            backgroundColor: "var(--ide-editor-selection-bg)"
          },
          ".cm-content ::selection": { backgroundColor: "var(--ide-editor-selection-bg)" },
        }, { dark: true })
      ]
    });

    let view: EditorView;
    try {
      view = new EditorView({ state: createState(), parent: editorHost });
    } catch (error) {
      editorHost.replaceChildren();
      console.error("源码编辑器初始化失败", error);
      setInitializationError(`源码编辑器初始化失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    setInitializationError("");
    viewRef.current = view;
    linkEditors.set(view, () => navigationEnabledRef.current ? tabRef.current : undefined);

    const stopTrackingLocation = trackEditorLocation(
      view, pane, () => previousTabId.current, () => tabRef.current?.id,
    );

    const handleJump = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const state = useWorkspaceStore.getState();
      const activeId = pane === "left" ? state.activeLeftTabId : state.activeRightTabId;
      if (navigationEnabledRef.current && activeId === tabRef.current?.id && samePath(detail.path, tabRef.current?.path ?? "") && viewRef.current) {
        viewRef.current.dispatch({
          selection: { anchor: detail.pos },
          scrollIntoView: true
        });
        viewRef.current.focus();
      }
    };
    window.addEventListener("editor-jump", handleJump);

    return () => {
      viewRef.current = null;
      try {
        stopTrackingLocation();
        clearTimeout(compositionTimer);
        window.removeEventListener("editor-jump", handleJump);
        cancelDrag.current?.();
        flushEditorContent();
      } finally {
        linkEditors.delete(view);
        view.destroy();
        composing.current = false;
        pendingCompositionFlush.current = false;
      }
    };
  };

  useEffect(() => {
    cancelDrag.current?.();
    setLinkReady(false);
  }, [activeTabId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let cancelled = false;
    view.dispatch({ effects: httpHighlightCompartment.current.reconfigure(isHttp ? httpHighlightPlugin : []) });
    view.dispatch({ effects: languageCompartment.current.reconfigure([]) });
    languageForPath(activeTab?.path ?? "").then(extension => {
      if (!cancelled && viewRef.current === view) {
        view.dispatch({ effects: languageCompartment.current.reconfigure(extension) });
      }
    }).catch(error => console.error("Unable to load syntax highlighting", error));
    return () => { cancelled = true; };
  }, [activeTab?.path, isHttp]);

  // 内容更新（包括自动保存反馈）不应恢复已保存的位置。
  useEffect(() => {
    const view = viewRef.current;
    if (!view || composing.current || view.composing) return;
    const pendingLocalEdit = previousTabId.current === activeTabId && activeTabId && hasPendingEditorContent(activeTabId, pane);
    if (pendingLocalEdit) return;

    const state = useWorkspaceStore.getState();
    const latest = (pane === "left" ? state.leftTabs : state.rightTabs).find(tab => tab.id === activeTabId);
    if (!latest || latest.content !== activeTab?.content || latest.reloadToken !== activeTab?.reloadToken) return;
    syncEditorContent(view, latest.content ?? "", syncingContent);
  }, [activeTabId, activeTab?.content, activeTab?.reloadToken, pane, compositionRevision]);

  // 仅在切换文档且新内容同步完成后恢复位置。
  useEffect(() => {
    const view = viewRef.current;
    if (view) {
      const previousId = previousTabId.current;
      const root = useWorkspaceStore.getState().rootPath;
      const location = root ? locationsRef.current.get(`${projectKey(root)}:${activeTabId}`) : undefined;
      const saved = root && activeTabId ? readUI(root, `editor:${pane}:${activeTabId}`) : undefined;
      if (location) {
        const length = view.state.doc.length;
        const anchor = Math.min(location.anchor, length);
        const head = Math.min(location.head, length);
        view.dispatch({ selection: { anchor, head }, effects: location.scroll });
      } else if (isRecord(saved) && typeof saved.anchor === "number" && typeof saved.head === "number"
        && typeof saved.top === "number" && typeof saved.left === "number"
        && [saved.anchor, saved.head, saved.top, saved.left].every(value => Number.isFinite(value) && value >= 0)) {
        const length = view.state.doc.length;
        view.dispatch({ selection: { anchor: Math.min(saved.anchor, length), head: Math.min(saved.head, length) } });
        const { top, left } = saved;
        view.requestMeasure({ read: () => null, write: () => {
          if (previousTabId.current !== activeTabId) return;
          view.scrollDOM.scrollTop = top;
          view.scrollDOM.scrollLeft = left;
        } });
      } else if (previousId !== activeTabId) {
        view.dispatch({ selection: { anchor: 0 } });
        view.scrollDOM.scrollTop = 0;
        view.scrollDOM.scrollLeft = 0;
      }
      previousTabId.current = activeTabId;
    }
  }, [activeTabId, pane]);

  // 等活动文档同步后再应用，包括新挂载的编辑器。
  useEffect(() => {
    const view = viewRef.current;
    if (!navigationEnabled || !view || !editorJump || !samePath(editorJump.path, activeTab?.path ?? "") || editorJump.pane !== pane) return;
    const line = view.state.doc.line(Math.max(1, Math.min(editorJump.line, view.state.doc.lines)));
    const point = editorJump.column === undefined ? undefined : Math.min(line.from + editorJump.column - 1, line.to);
    const from = Math.max(0, Math.min(editorJump.from ?? point ?? line.from, view.state.doc.length));
    const to = Math.max(from, Math.min(editorJump.to ?? point ?? line.to, view.state.doc.length));
    programmaticSelection.current = true;
    view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
    programmaticSelection.current = false;
    view.focus();
    if (useWorkspaceStore.getState().editorJump === editorJump) useWorkspaceStore.setState({ editorJump: null });
  }, [editorJump, activeTabId, activeTab?.path, activeTab?.content, pane, navigationEnabled]);

  return (
    <>
    {initializationError && <div role="alert" className="absolute inset-0 z-10 overflow-auto p-3 text-ui-sm/4 text-ide-status-red">{initializationError}</div>}
    {assetError && <div role="alert" className="absolute bottom-2 left-2 right-2 z-30 bg-ide-panel-bg p-2 text-ui-sm/4 text-ide-status-red" onClick={() => setAssetError("")}>{assetError}（点击关闭）</div>}
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild disabled={isSnapshot || (!isMarkdown && !isHttp)}>
        <div
          className="absolute inset-0 text-ui-title font-mono"
          onClick={() => { setFocusedPane(pane); setSpeechTarget({ kind: "editor", pane }); }}
        >
          <div ref={attachEditor} className="h-full w-full" />
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="ide-menu w-56 text-ui-title" collisionPadding={8}>
          {isMarkdown && !isSnapshot && (
            <>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("## ", "", "标题")}>
                <Heading2 size={14} className="text-ide-text-secondary" /> 二级标题
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("**", "**", "加粗文本")}>
                <Bold size={14} className="text-ide-text-secondary" /> 粗体
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("*", "*", "斜体文本")}>
                <Italic size={14} className="text-ide-text-secondary" /> 斜体
              </ContextMenu.Item>
              <ContextMenu.Separator className="h-px bg-ide-border my-1 mx-2" />
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("```\n", "\n```", "代码块")}>
                <Code size={14} className="text-ide-text-secondary" /> 代码块
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("> ", "", "引用内容")}>
                <Quote size={14} className="text-ide-text-secondary" /> 引用块
              </ContextMenu.Item>
              <ContextMenu.Separator className="h-px bg-ide-border my-1 mx-2" />
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("[", "](url)", "链接文本")}>
                <LinkIcon size={14} className="text-ide-text-secondary" /> 链接
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("![", "](url)", "图片描述")}>
                <ImageIcon size={14} className="text-ide-text-secondary" /> 图片
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("[", "](url)", "视频描述")}>
                <VideoIcon size={14} className="text-ide-text-secondary" /> 视频
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => setTableDialogOpen(true)}>
                <TableIcon size={14} className="text-ide-text-secondary" /> 表格...
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertMarkdown("\n---\n", "", "")}>
                <Minus size={14} className="text-ide-text-secondary" /> 水平分割线
              </ContextMenu.Item>
            </>
          )}
          {isHttp && !isSnapshot && (
            <>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertHttpTemplate("GET")}>
                <Globe size={14} className="text-ide-text-secondary" /> GET 请求模板
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertHttpTemplate("POST")}>
                <Send size={14} className="text-ide-text-secondary" /> POST 请求模板
              </ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => insertHttpTemplate("IMAGE_EDIT")}>
                <Send size={14} className="text-ide-text-secondary" /> POST 请求模板-图片
              </ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
    {linkReady && (
      <div className="absolute top-2 right-4 z-20 flex items-center gap-2 rounded-sm border border-ide-accent bg-ide-panel-bg px-3 py-2 text-ui-sm/4 shadow-popover">
        <button type="button" onPointerDown={startLinkDrag} className="cursor-crosshair touch-none text-ide-link" aria-label={editingLink ? "拖拽重新设置双链目标" : "拖拽到文件或标题生成双链"}>
          {dragging ? "松手链接到目标文件或标题" : editingLink ? "⤳ 拖拽重新建立链接" : "⤳ 拖拽到文件或标题生成双链"}
        </button>
        <button type="button" onClick={() => { cancelDrag.current?.(); setLinkReady(false); }} aria-label="取消双链生成">×</button>
      </div>
    )}
    {tableDialogOpen && (
      <InsertTableDialog
        onClose={() => setTableDialogOpen(false)}
        onInsert={handleInsertTable}
      />
    )}
    </>
  );
};

export const CodeMirrorEditor = React.memo(CodeMirrorEditorImpl, (previous, next) =>
  previous.pane === next.pane && previous.tabId === next.tabId && previous.navigationEnabled === next.navigationEnabled
);
