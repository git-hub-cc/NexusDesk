import { samePath } from "@/utils/paths";
// src/components/layout/TerminalSession.tsx
import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Channel, invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { IBuffer, ILink, IMarker, ITheme } from "@xterm/xterm";
import { Terminal } from "@xterm/xterm";
import { Trash2 } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { useLayoutStore } from "@/stores/layoutStore";
import { useTerminalStore, type SessionInfo, type TerminalFocusRequest } from "@/stores/terminalStore";
import { playAndroidAlert, readAlertLine, useAndroidAlertStore } from "@/stores/androidAlertStore";
import { fsApi } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { resolveLocalTerminalLink, resolveTerminalPath, terminalBufferFileLinks, terminalBufferUrlLinks } from "@/features/terminal/utils/terminalLinks";
import { isRemotePath, remotePath, remoteUri } from "@/features/workspace/utils/remote";
import { matchTerminalHistory, terminalPromptInput } from "@/features/terminal/utils/terminalHistory";
import { resizeWindowsShellPrompt } from "@/features/terminal/utils/resizeWindowsShellPrompt";
import { trackCodexReplayViewport } from "@/features/terminal/utils/codexReplayViewport";
import { receiveCommitDraft } from "@/features/codex/utils/codexCommitMessage";
import { terminalDropEvent, terminalDropText, type TerminalDropDetail } from "@/features/terminal/utils/terminalDrop";
import { terminalCwdFromOsc7 } from "@/features/terminal/utils/terminalCwd";
import { canReadAsText } from "@/utils/assets";
import { openWorkspaceFile } from "@/features/workspace/utils/workspaceFile";

const RESIZE_REDRAW_GRACE_MS = 150;
const WINDOW_RESIZE_SETTLE_MS = 120;
const INPUT_TRACE_DURATION_MS = 120_000;

function getTerminalTheme(theme: CSSStyleDeclaration, usesConpty: boolean): ITheme {
  return {
    background: theme.getPropertyValue("--ide-bg").trim(),
    foreground: theme.getPropertyValue("--ide-text-primary").trim(),
    cursor: theme.getPropertyValue("--ide-fg").trim(),
    selectionBackground: theme.getPropertyValue("--ide-terminal-selection-bg").trim(),
    // ConPTY 用 ANSI 黑色擦除输入。xterm 渲染文字时会单独调整前景对比度。
    black: theme.getPropertyValue(usesConpty ? "--ide-bg" : "--ide-terminal-black").trim(),
    brightBlack: theme.getPropertyValue("--ide-terminal-bright-black").trim(),
    white: theme.getPropertyValue("--ide-terminal-white").trim(),
    brightWhite: theme.getPropertyValue("--ide-terminal-bright-white").trim(),
    yellow: theme.getPropertyValue("--ide-terminal-yellow").trim(),
    brightYellow: theme.getPropertyValue("--ide-terminal-bright-yellow").trim(),
    cyan: theme.getPropertyValue("--ide-terminal-cyan").trim(),
    brightCyan: theme.getPropertyValue("--ide-terminal-bright-cyan").trim(),
    blue: theme.getPropertyValue("--ide-terminal-blue").trim(),
    brightBlue: theme.getPropertyValue("--ide-terminal-bright-blue").trim(),
    green: theme.getPropertyValue("--ide-terminal-green").trim(),
    brightGreen: theme.getPropertyValue("--ide-terminal-bright-green").trim(),
    red: theme.getPropertyValue("--ide-terminal-red").trim(),
    brightRed: theme.getPropertyValue("--ide-terminal-bright-red").trim(),
    magenta: theme.getPropertyValue("--ide-terminal-magenta").trim(),
    brightMagenta: theme.getPropertyValue("--ide-terminal-bright-magenta").trim(),
  };
}

function listenForTerminalClipboard({
  element, terminal, id, remote, canPaste, pasteInput, focusTerminal, report, traceInput,
}: {
  element: HTMLElement;
  terminal: Terminal;
  id: string;
  remote: boolean;
  canPaste: () => boolean;
  pasteInput: (text: string) => void;
  focusTerminal: () => void;
  report: (error: unknown) => void;
  traceInput: () => void;
}) {
  const contextMenu = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (terminal.hasSelection()) {
      if (!remote) console.info(`Terminal context menu id=${id} action=copy`);
      void navigator.clipboard.writeText(terminal.getSelection()).catch(report);
    } else {
      void navigator.clipboard.readText().then(text => {
        const ready = canPaste();
        if (!remote) {
          console.info(`Terminal clipboard paste id=${id} utf16_units=${text.length} ready=${ready}`);
        }
        if (ready) {
          traceInput();
          pasteInput(text);
          focusTerminal();
        }
      }).catch(error => {
        if (!remote) console.warn(`Terminal clipboard paste failed id=${id}`);
        report(error);
      });
    }
  };
  element.addEventListener("contextmenu", contextMenu, true);
  return () => element.removeEventListener("contextmenu", contextMenu, true);
}

function listenForTerminalDrop({
  element, session, getCwd, canPaste, pasteInput, focusTerminal, report, setDraggingFiles,
}: {
  element: HTMLElement;
  session: SessionInfo;
  getCwd: () => string | null;
  canPaste: () => boolean;
  pasteInput: (text: string) => void;
  focusTerminal: () => void;
  report: (error: unknown) => void;
  setDraggingFiles: (dragging: boolean) => void;
}) {
  const dragTypes = ['application/x-nexusdesk-files', 'application/x-nexusdesk-file', 'application/x-nexusdesk-logical-file'];
  const pastePaths = (paths: unknown) => {
    if (!canPaste()) throw new Error("终端尚未就绪或已退出");
    const text = terminalDropText(paths, { ...session, cwd: getCwd() }, navigator.userAgent.includes('Windows'));
    if (text) pasteInput(text);
    focusTerminal();
  };
  const externalDrop = (event: Event) => {
    const detail = (event as CustomEvent<TerminalDropDetail>).detail;
    if (detail.sessionId !== session.id) return;
    setDraggingFiles(false);
    try {
      if (detail.error) throw new Error(detail.error);
      pastePaths(detail.paths);
    } catch (error) { report(error); }
  };
  window.addEventListener(terminalDropEvent, externalDrop);
  const dragOver = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer?.types.some(type => type === 'Files' || dragTypes.includes(type))) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingFiles(true);
    transfer.dropEffect = 'copy';
  };
  const dragEnd = () => setDraggingFiles(false);
  const drop = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer || !transfer.types.some(type => type === 'Files' || dragTypes.includes(type))) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingFiles(false);
    try {
      if (!dragTypes.some(type => transfer.types.includes(type))) {
        const bridge = (window as unknown as { chrome?: { webview?: { postMessageWithAdditionalObjects?: (message: string, files: File[]) => void } } }).chrome?.webview;
        if (!bridge?.postMessageWithAdditionalObjects) throw new Error("当前环境无法获取拖入文件的完整路径");
        bridge.postMessageWithAdditionalObjects(`nexusdesk-terminal-drop:${JSON.stringify({ sessionId: session.id })}`, Array.from(transfer.files));
        return;
      }
      const multiple = transfer.getData(dragTypes[0]);
      const paths: unknown = multiple ? JSON.parse(multiple) : [transfer.getData(dragTypes[1]) || transfer.getData(dragTypes[2])];
      pastePaths(paths);
    } catch (error) { report(error); }
  };
  const dropElement = element.parentElement ?? element;
  dropElement.addEventListener('dragover', dragOver, true);
  dropElement.addEventListener('drop', drop, true);
  dropElement.addEventListener('dragleave', dragEnd, true);
  window.addEventListener('dragend', dragEnd);
  return () => {
    dropElement.removeEventListener('dragover', dragOver, true);
    dropElement.removeEventListener('drop', drop, true);
    dropElement.removeEventListener('dragleave', dragEnd, true);
    window.removeEventListener('dragend', dragEnd);
    window.removeEventListener(terminalDropEvent, externalDrop);
  };
}

export function TerminalSession({ session, active, focusRequest, autoResize, onExit }: {
  session: SessionInfo;
  active: boolean;
  focusRequest?: TerminalFocusRequest;
  autoResize: boolean;
  onExit?: (id: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const sessionCwd = useRef(session.cwd);
  sessionCwd.current = session.cwd;
  const historyTransparency = useTerminalStore(state => state.historyTransparency);
  const [history, setHistory] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [dismissedHistoryQuery, setDismissedHistoryQuery] = useState<string | null>(null);
  const queryRef = useRef(query);
  queryRef.current = query;
  const [historyError, setHistoryError] = useState("");
  const [commitCaptureNotice, setCommitCaptureNotice] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const focusWhenReady = useRef<Promise<(() => void) | undefined> | null>(null);
  const clearScrollbackAfterCommand = useRef(false);
  const fillHistory = useRef<(command: string, execute?: boolean) => void>(() => {});
  const historyClickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const matches = !active || dismissedHistoryQuery === query ? [] : matchTerminalHistory(history, query);
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const isActive = useRef(active);
  isActive.current = active;
  const updateVisibility = useRef<() => void>(() => {});
  const autoFitRef = useRef<() => void>(() => {});
  const shouldAutoResize = useRef(false);
  shouldAutoResize.current = active && autoResize;
  const onExitRef = useRef(onExit);

  useEffect(() => {
    onExitRef.current = onExit;
  }, [onExit]);

  useEffect(() => {
    clearScrollbackAfterCommand.current = false;
    const { initialPaste, ...launchSession } = session;
    let pendingPaste = initialPaste;
    let composing = false;
    let focusAfterComposition = false;
    let historyReady = false;
    let historySubmission = false;
    const readCommand = () => {
      if (terminal.buffer.active.type !== 'normal' || composing) return undefined;
      const buffer = terminal.buffer.active;
      const row = buffer.baseY + buffer.cursorY;
      const line = buffer.getLine(row);
      // 自动换行或续行输入完全交由 shell 处理。
      if (!line || line.isWrapped || buffer.getLine(row + 1)?.isWrapped) return undefined;
      if (terminalPromptInput(line.translateToString(false, 0, buffer.cursorX)) === undefined) return undefined;
      return terminalPromptInput(line.translateToString(true));
    };
    void invoke<string[]>("load_terminal_history").then(entries => {
      if (!disposed) { setHistory(entries); historyReady = true; }
    }).catch(error => { if (!disposed) setHistoryError(String(error)); });

    const element = host.current;
    if (!element) return;
    const launch = session.command.match(/^\s*(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))(?:\s|$)/);
    const executable = launch?.slice(1).find(value => value !== undefined) ?? "";
    const isCodex = /(?:^|[\\/])codex(?:-[\w-]+-pc-windows-msvc)?(?:\.(?:exe|cmd|ps1))?$/i.test(executable);
    const activateUrl = (event: MouseEvent, uri: string) => {
      if (!event.ctrlKey || event.button !== 0) return;
      event.preventDefault();
      try {
        const url = new URL(uri);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
        const state = useWorkspaceStore.getState();
        const id = `browser:${crypto.randomUUID()}`;
        state.openTab({ id, path: id, title: url.hostname, browser: { root: state.rootPath ?? '', url: url.href } });
      } catch { /* 忽略无效网址 */ }
    };
    // 限制长期运行 TUI 的滚动 cell 数量，避免 WebView renderer 内存持续增长。
    const style = getComputedStyle(element);
    const usesConpty = !session.remoteId && navigator.userAgent.includes('Windows');
    const terminal = new Terminal({
      allowProposedApi: true,
      altClickMovesCursor: false,
      cursorBlink: isActive.current,
      fontSize: Math.max(14, Number.parseFloat(style.getPropertyValue("--ide-font-ui-base"))),
      fontFamily: style.getPropertyValue("--ide-font-terminal").trim(),
      fontWeight: "500",
      minimumContrastRatio: 4.5,
      theme: getTerminalTheme(style, usesConpty),
      scrollback: 2000,
      linkHandler: { activate: activateUrl },
    });
    if (usesConpty) {
      terminal.options.windowsPty = { backend: 'conpty' };
    }
    // Windows Codex 可能将 OSC 颜色响应读成按键。让它使用内置的默认配色。
    const colorQueries = usesConpty && isCodex ? [10, 11].map(identifier =>
      terminal.parser.registerOscHandler(identifier, value => value === '?')) : [];
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";

    let copyAttempt = 0;
    const copySelection = async () => {
      const attempt = ++copyAttempt;
      const selection = terminal.getSelection();
      const range = terminal.getSelectionPosition();
      setCopyFailed(false);
      try {
        await navigator.clipboard.writeText(selection);
      } catch {
        if (!disposed && attempt === copyAttempt) setCopyFailed(true);
        return;
      }
      if (disposed || attempt !== copyAttempt) return;
      const current = terminal.getSelectionPosition();
      if (range && current && range.start.x === current.start.x && range.start.y === current.start.y &&
          range.end.x === current.end.x && range.end.y === current.end.y && terminal.getSelection() === selection) {
        terminal.clearSelection();
      }
    };

    const pasteInput = (text: string) => {
      onTerminalUserInput();
      terminal.paste(text);
    };
    terminal.attachCustomKeyEventHandler((e) => {
      if (e.key === 'Alt') return false;
      if (isCodex && !session.remoteId && e.type === 'keydown' && e.key === 'Enter'
        && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !composing && !e.isComposing) {
        e.preventDefault();
        onTerminalUserInput();
        // xterm 会将 Shift+Enter 发送为普通回车，需显式传递 Shift 修饰键。
        terminal.input(usesConpty ? '\x1b[13;28;13;1;16;1_' : '\x1b[13;2u', true);
        return false;
      }
      if (e.type === 'keydown' && e.key === 'Escape' && matchesRef.current.length > 0) {
        e.preventDefault();
        setDismissedHistoryQuery(queryRef.current);
        return false;
      }
      if (terminal.buffer.active.type === 'normal' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (e.type === 'keydown') {
          e.preventDefault();
          onTerminalUserInput();
          // PSReadLine 的 SelectAll 让选中和替换操作留在 shell 内部。
          terminal.input('\x01', true);
        }
        return false;
      }
      if (e.type === 'keydown' && e.key.toLowerCase() === 'c' && e.ctrlKey) {
        if (terminal.hasSelection()) {
          e.preventDefault();
          void copySelection();
          return false;
        }
      }
      return true;
    });

    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const themeObserver = new MutationObserver(() => {
      terminal.options.theme = getTerminalTheme(getComputedStyle(element), usesConpty);
      terminal.refresh(0, terminal.rows - 1);
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const setAltCursor = (pressed: boolean) => {
      element.toggleAttribute("data-alt-pressed", pressed);
    };
    const onAltKey = (event: KeyboardEvent) => setAltCursor(event.altKey);
    const onWindowBlur = () => setAltCursor(false);
    const onTerminalMouseDown = (event: MouseEvent) => {
      if (!event.altKey || event.button !== 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      window.dispatchEvent(new CustomEvent("nexusdesk-speech-toggle"));
    };
    element.addEventListener("mousedown", onTerminalMouseDown, true);
    window.addEventListener("keydown", onAltKey);
    window.addEventListener("keyup", onAltKey);
    window.addEventListener("blur", onWindowBlur);
    // 保持浏览器隐藏的 textarea 关联同一 TSF 上下文。
    // Windows 输入法组字期间调用 xterm.focus() 可能使 IME 脱离，
    // 导致提交的字符串同时经 IMM32 和 TSF 两条路径送达。
    const focusTerminal = () => {
      if (composing) { focusAfterComposition = true; return; }
      terminal.focus();
    };
    let compositionOffset: number | undefined;
    const compositionStart = () => {
      composing = true;
      compositionOffset = terminal.textarea?.value.length;
    };
    const compositionEnd = () => {
      composing = false;
      const offset = compositionOffset;
      compositionOffset = undefined;
      if (offset !== undefined) {
        // 与 xterm 一样，等浏览器更新 textarea 后再读取组字结果。
        setTimeout(() => {
          const text = terminal.textarea?.value.slice(offset, compositionOffset);
          if (!disposed && text) onTerminalUserInput();
        }, 0);
      }
      if (focusAfterComposition) {
        focusAfterComposition = false;
        requestAnimationFrame(() => { if (!disposed) terminal.focus(); });
      }
    };
    element.addEventListener("compositionstart", compositionStart, true);
    element.addEventListener("compositionend", compositionEnd, true);
    const updateAlertPreview = () => {
      const { previewTarget, previewText } = useAndroidAlertStore.getState();
      if (previewTarget?.sessionId !== session.id) return;
      const text = readAlertLine(terminal.buffer.active, previewTarget.fromBottom)?.text;
      if (text !== previewText) useAndroidAlertStore.setState({ previewText: text });
    };
    const unsubscribeAlertPreview = useAndroidAlertStore.subscribe((state, previous) => {
      if (state.previewTarget !== previous.previewTarget) updateAlertPreview();
    });
    updateAlertPreview();
    const pasteWhenReady = () => {
      if (!pendingPaste || !started || disposed || exited || !terminal.modes.bracketedPasteMode) return;
      const buffer = terminal.buffer.active;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY);
      // Codex 会先开启括号粘贴模式，再绘制输入框。
      if (!/^\s*› +$/.test(line?.translateToString(false, 0, buffer.cursorX) ?? '')) return;
      const text = pendingPaste;
      pendingPaste = undefined;
      pasteInput(text);
    };
    const updateHistoryQuery = () => {
      if (isActive.current) setQuery(historyReady && !exited ? readCommand() ?? '' : '');
    };
    updateVisibility.current = () => {
      terminal.options.cursorBlink = isActive.current;
      if (!isActive.current) cancelViewportRestore();
      updateHistoryQuery();
    };
    let explicitScrollbackErasePending = false;
    const parsedOutput = terminal.onWriteParsed(() => {
      updateAlertPreview();
      if (disposed || exited) return;
      if (isCodex) traceViewportAfterOutput();
      if (usesConpty && isCodex) restoreResizeViewport();
      pasteWhenReady();
      // cls/clear 会清屏，但 shell 不会替 xterm 清理其滚动缓冲。
      // 等清屏序列解析完成后再清除，避免把命令本身或清屏前的内容保留下来。
      if (clearScrollbackAfterCommand.current && terminal.buffer.active.type === 'normal') {
        clearScrollbackAfterCommand.current = false;
        cancelViewportRestore();
        explicitScrollbackErasePending = true;
        // xterm 没有公开清理滚动缓冲的方法，使用标准的 CSI 3 J 擦除滚动缓冲。
        terminal.write("\x1b[3J", () => { explicitScrollbackErasePending = false; });
      }
      updateHistoryQuery();
    });
    const cwdReport = session.remoteId ? undefined : terminal.parser.registerOscHandler(7, value => {
      const cwd = terminalCwdFromOsc7(value, navigator.userAgent.includes("Windows"));
      if (cwd) useTerminalStore.getState().updateSessionCwd(session.id, cwd);
      return cwd !== undefined;
    });
    const id = crypto.randomUUID();
    const remoteId = session.remoteId;
    const terminalInvoke = async <T,>(command: string, args: Record<string, unknown>) => {
      const began = Date.now();
      const timer = setTimeout(() => console.warn(`Terminal IPC stalled id=${id} operation=${command} elapsed_ms=${Date.now() - began}`), 5000);
      const remoteCommand = remoteId && command !== "acknowledge_terminal_output";
      try {
        return await invoke<T>(
          remoteCommand ? ({ start_terminal: "start_remote_terminal", write_terminal: "write_remote_terminal", resize_terminal: "resize_remote_terminal", close_terminal: "close_remote_terminal" }[command] ?? command) : command,
          remoteCommand ? { ...args, id: remoteId, terminalId: id, cwd: sessionCwd.current ? remotePath(sessionCwd.current).path : null } : args,
        );
      } catch (error) {
        console.error(`Terminal IPC failed id=${id} operation=${command} elapsed_ms=${Date.now() - began}`, error);
        throw error;
      } finally {
        clearTimeout(timer);
        if (Date.now() - began >= 500) console.info(`Terminal IPC completed id=${id} operation=${command} elapsed_ms=${Date.now() - began}`);
      }
    };
    let disposed = false;
    let started = false;
    let startRequested = false;
    let exited = false;
    let traceInputUntil = 0;
    const pendingInput: string[] = [];
    const report = (error: unknown) => {
      if (disposed) return;
      terminal.writeln(`\r\n\x1b[31m${String(error)}\x1b[0m`);
    };
    // 即使在普通缓冲区中，鼠标报告也可能消耗滚轮事件。
    // 在 xterm 将事件作为应用输入转发给 Codex 之前捕获它们。
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && event.deltaY) cancelViewportRestore();
      if (!/\bcodex\b/i.test(session.command) || terminal.buffer.active.type !== 'normal' || event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const lineHeight = element.clientHeight / terminal.rows || 16;
      const lines = event.deltaMode === 1 ? event.deltaY
        : event.deltaMode === 2 ? event.deltaY * terminal.rows : event.deltaY / lineHeight;
      terminal.scrollLines(Math.sign(lines) * Math.max(1, Math.round(Math.abs(lines))));
    };
    element.addEventListener('wheel', wheel, { capture: true, passive: false });
    const onScrollKey = (event: KeyboardEvent) => {
      if (event.shiftKey && (event.key === 'PageUp' || event.key === 'PageDown')) cancelViewportRestore();
    };
    const onScrollbarPointer = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.xterm-scrollable-element > .scrollbar')) {
        cancelViewportRestore();
      }
    };
    element.addEventListener('keydown', onScrollKey, true);
    element.addEventListener('pointerdown', onScrollbarPointer, true);
    const canPaste = () => started && !exited && !disposed;
    const removeClipboardListener = listenForTerminalClipboard({
      element, terminal, id, remote: Boolean(remoteId), canPaste, pasteInput, focusTerminal, report,
      traceInput: () => {
        if (!remoteId) traceInputUntil = performance.now() + INPUT_TRACE_DURATION_MS;
      },
    });
    const removeDropListeners = listenForTerminalDrop({
      element, session, getCwd: () => sessionCwd.current, canPaste, pasteInput, focusTerminal, report, setDraggingFiles,
    });
    let hoveredLink: ILink | undefined;
    let hoveredRowRanges: ILink['range'][] | undefined;
    const terminalRows = isCodex ? element.querySelector<HTMLElement>('.xterm-rows') : null;
    const wrappedLinkUnderline = document.createElement('div');
    wrappedLinkUnderline.setAttribute('aria-hidden', 'true');
    wrappedLinkUnderline.hidden = true;
    terminalRows?.after(wrappedLinkUnderline);
    const drawWrappedLink = () => {
      wrappedLinkUnderline.replaceChildren();
      if (!terminalRows || !hoveredRowRanges) return;
      for (const { start, end } of hoveredRowRanges) {
        const row = terminalRows.children[start.y - terminal.buffer.active.viewportY - 1];
        if (!(row instanceof HTMLElement)) continue;
        const cellWidth = row.getBoundingClientRect().width / terminal.cols;
        const underline = document.createElement('div');
        underline.className = 'terminal-wrapped-link-underline';
        underline.style.left = `${(start.x - 1) * cellWidth}px`;
        underline.style.top = `${row.offsetTop + row.offsetHeight}px`;
        underline.style.width = `${(end.x - start.x + 1) * cellWidth}px`;
        wrappedLinkUnderline.append(underline);
      }
    };
    const redrawWrappedLinkOnScroll = terminal.onScroll(drawWrappedLink);
    const clearWrappedLinkOnResize = terminal.onResize(() => {
      if (!hoveredRowRanges) return;
      hoveredLink = undefined;
      hoveredRowRanges = undefined;
      drawWrappedLink();
    });
    let linkClickTimer: number | undefined;
    let pendingLinkPath: string | undefined;
    const updateLinkModifier = (event: KeyboardEvent | MouseEvent) => {
      if (hoveredLink?.decorations) {
        hoveredLink.decorations.underline = !hoveredRowRanges && event.ctrlKey;
        hoveredLink.decorations.pointerCursor = event.ctrlKey;
      }
      wrappedLinkUnderline.hidden = !hoveredRowRanges || !event.ctrlKey;
    };
    const clearLinkHover = () => {
      if (hoveredLink?.decorations) {
        hoveredLink.decorations.underline = false;
        hoveredLink.decorations.pointerCursor = false;
      }
      wrappedLinkUnderline.hidden = true;
    };
    window.addEventListener('keydown', updateLinkModifier);
    window.addEventListener('keyup', updateLinkModifier);
    window.addEventListener('blur', clearLinkHover);
    element.addEventListener('mousemove', updateLinkModifier);
    const linkProvider = terminal.registerLinkProvider({
      provideLinks: (lineNumber, callback) => {
        const buffer = terminal.buffer.active;
        const alternate = buffer.type === 'alternate';
        if (alternate && !isCodex) { callback([]); return; }
        const urlLinks = alternate ? [] : terminalBufferUrlLinks(buffer, lineNumber, terminal.cols, !remoteId);
        const fileLinks = terminalBufferFileLinks(buffer, lineNumber, terminal.cols, !remoteId, isCodex);
        callback(fileLinks.filter(link => !alternate || link.source).map<ILink>(link => {
          if (link.source) {
            return {
              text: link.text,
              range: link.range,
              activate: (event: MouseEvent) => {
                if (event.button !== 0) return;
                event.preventDefault();
                void (async () => {
                  const state = useWorkspaceStore.getState();
                  const currentCwd = sessionCwd.current;
                  const cwd = remoteId ? (currentCwd ? remotePath(currentCwd).path : "/") : currentCwd ?? state.rootPath;
                  const absolute = resolveTerminalPath(link.path, cwd);
                  const path = remoteId ? remoteUri(remoteId, absolute) : absolute;
                  if (!canReadAsText(path)) throw new Error("链接目标不支持文本编辑");
                  const pane = state.isSplitMode ? state.focusedPane : "left";
                  if (!await openWorkspaceFile(path, { pane, isCurrent: () => !disposed })) return;
                  const current = useWorkspaceStore.getState();
                  const tabId = pane === "left" ? current.activeLeftTabId : current.activeRightTabId;
                  if (!tabId) return;
                  current.setMarkdownMode(tabId, pane, "source");
                  useWorkspaceStore.setState({ editorJump: { path, pane, line: link.line, column: link.column } });
                })().catch(report);
              },
            };
          }
          const rowRanges = terminalRows ? link.rowRanges : undefined;
          const terminalLink: ILink = {
          text: link.text,
          range: rowRanges?.find(range => range.start.y === lineNumber) ?? link.range,
          decorations: { underline: false, pointerCursor: false },
          hover: event => {
            hoveredLink = terminalLink;
            hoveredRowRanges = rowRanges;
            if (rowRanges) drawWrappedLink();
            updateLinkModifier(event);
          },
          leave: () => {
            if (hoveredLink !== terminalLink) return;
            hoveredLink = undefined;
            hoveredRowRanges = undefined;
            wrappedLinkUnderline.hidden = true;
          },
          activate: event => {
            if (!event.ctrlKey || event.button !== 0) return;
            event.preventDefault();
            if (remoteId) {
              const cwd = sessionCwd.current ? remotePath(sessionCwd.current).path : "/";
              const absolute = link.path.startsWith("/") ? link.path : `${cwd.replace(/\/$/, "")}/${link.path}`;
              const path = remoteUri(remoteId, absolute);
              void (async () => {
                const state = useWorkspaceStore.getState();
                if (await fsApi.isDirectory(path)) { await state.loadDirectory(path); state.triggerLocate(); return; }
                const content = await fsApi.readFile(path);
                if (!disposed) state.openTab({ id: path, path, title: absolute.split("/").pop()!, content, markdownMode: "source" });
              })().catch(report);
              return;
            }
            const cwd = sessionCwd.current ?? useWorkspaceStore.getState().rootPath;
            const resolved = resolveTerminalPath(link.path, cwd);
            if (pendingLinkPath !== resolved || event.detail < 2) {
              window.clearTimeout(linkClickTimer);
              pendingLinkPath = resolved;
              linkClickTimer = window.setTimeout(() => {
                pendingLinkPath = undefined;
                void (async () => {
                  const path = await resolveLocalTerminalLink(link, cwd, fsApi.isDirectory);
                  if (!disposed) await revealItemInDir(path);
                })().catch(report);
              }, 500);
              return;
            }
            window.clearTimeout(linkClickTimer);
            pendingLinkPath = undefined;
            void (async () => {
            const state = useWorkspaceStore.getState();
            const path = await resolveLocalTerminalLink(link, cwd, fsApi.isDirectory);
            if (disposed) return;
            if (await fsApi.isDirectory(path)) {
              await revealItemInDir(path);
              return;
            }
            const bytes = new Uint8Array(await fsApi.readBinaryFile(path));
            let diskContent: string;
            try {
              diskContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            } catch {
              await revealItemInDir(path);
              return;
            }
            // 二进制格式也可能包含有效 UTF-8，因此还需拒绝其中的控制字节。
            // eslint-disable-next-line no-control-regex -- 显式检测控制字符或 ASCII 范围，保留输入校验语义。
            if (/[\x00-\x08\x0e-\x1f\x7f]/.test(diskContent)) {
              await revealItemInDir(path);
              return;
            }
            const existing = [...state.leftTabs, ...state.rightTabs].find(tab => samePath(resolveTerminalPath(tab.path, state.rootPath), path) && !tab.revision && tab.diff === undefined);
            const content = existing?.content ?? diskContent;
            if (disposed) return;
            const targetPath = existing?.path ?? path;
            state.openTab({ ...(existing ?? {}), id: existing?.id ?? path, path: targetPath, title: existing?.title ?? path.split('/').pop()!, content, markdownMode: 'source' });
            state.setMarkdownMode(existing?.id ?? path, useWorkspaceStore.getState().focusedPane, 'source');
            const lines = content.split('\n');
            const line = Math.min(link.line, lines.length) - 1;
            const pos = lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0) + Math.min(link.column - 1, lines[line].replace(/\r$/, '').length);
            window.setTimeout(() => window.dispatchEvent(new CustomEvent('editor-jump', { detail: { path: targetPath, pos } })), 50);
          })().catch(report); },
          };
          return terminalLink;
        }).concat(urlLinks.map(link => {
          const terminalLink: ILink = {
            text: link.text,
            range: link.range,
            decorations: { underline: false, pointerCursor: false },
            hover: event => { hoveredLink = terminalLink; updateLinkModifier(event); },
            leave: () => { if (hoveredLink === terminalLink) hoveredLink = undefined; },
            activate: event => activateUrl(event, link.url),
          };
          return terminalLink;
        })));
      },
    });
    let lastSize = "";
    let resizeFrame = 0;
    let windowResizeTimer: ReturnType<typeof setTimeout> | undefined;
    let resizing = false;
    let resizeAgain = false;
    let outputPaused = false;
    let finishOutputBarrier: (() => void) | undefined;
    let panelDragging = false;
    let resizeAfterDrag = false;
    let parsedBatches = 0;
    let receivedBatches = 0;
    let acknowledgingOutput = false;
    let acknowledgementScheduled = false;
    let writeQueue: Promise<void> = Promise.resolve();
    let pendingWrite = "";
    let writeScheduled = false;
    let nextInputBatch = 0;
    let pendingInputBatch: number | undefined;
    // Rust 已合批。仅在调整终端网格时暂存收到的数据。
    const pausedOutput: Uint8Array[] = [];
    const queueInput = (data: string) => {
      pendingWrite += data;
      if (data.includes('\x03')) console.info(`Terminal interrupt queued id=${id} pending_chars=${pendingWrite.length}`);
      if (!remoteId && performance.now() < traceInputUntil) {
        pendingInputBatch ??= ++nextInputBatch;
        console.info(`Terminal input queued id=${id} batch=${pendingInputBatch} utf16_units=${data.length}`);
      }
      if (writeScheduled) return;
      writeScheduled = true;
      // 同一轮事件和等待中的输入合并发送，始终保持原始字节顺序。
      writeQueue = writeQueue.then(async () => {
        writeScheduled = false;
        const batch = pendingWrite;
        const inputBatch = pendingInputBatch;
        pendingWrite = "";
        pendingInputBatch = undefined;
        if (inputBatch !== undefined) {
          console.info(`Terminal input dispatch id=${id} batch=${inputBatch} utf16_units=${batch.length} skipped=${disposed || exited}`);
        }
        if (!disposed && !exited) {
          await terminalInvoke<void>("write_terminal", { id, data: batch, inputBatch });
        }
      }).catch(report);
    };
    let fontsReady = false;
    const dimensions = () => ({ id, cols: Math.max(1, terminal.cols), rows: Math.max(1, terminal.rows),
      pixelWidth: Math.min(65535, Math.round(element.clientWidth * (window.devicePixelRatio || 1))),
      pixelHeight: Math.min(65535, Math.round(element.clientHeight * (window.devicePixelRatio || 1))) });
    const sizeKey = (size: { cols: number; rows: number }) => `${size.cols}:${size.rows}`;
    const acknowledgeOutput = async () => {
      if (disposed || acknowledgingOutput) return;
      acknowledgingOutput = true;
      try {
        let sent: number;
        do {
          sent = parsedBatches;
          await terminalInvoke("acknowledge_terminal_output", { id, parsedBatches: sent });
        } while (!disposed && sent !== parsedBatches);
      } catch (error) {
        if (!disposed) report(error);
      } finally {
        acknowledgingOutput = false;
      }
    };
    type AlertMatch = { rule: NonNullable<ReturnType<typeof useAndroidAlertStore.getState>["rule"]>; row: number; text: string; bufferType: string };
    let lastAlert: AlertMatch | undefined;
    let resizeAlert: AlertMatch | undefined;
    let resizeAlertUntil = 0;
    const checkAndroidAlert = () => {
      const { rule } = useAndroidAlertStore.getState();
      if (disposed || rule?.sessionId !== session.id) return;
      const buffer = terminal.buffer.active;
      const line = readAlertLine(buffer, rule.fromBottom);
      if (!line) {
        lastAlert = undefined;
        return;
      }
      if (lastAlert?.rule === rule && lastAlert.bufferType === buffer.type &&
          lastAlert.row === line.row && lastAlert.text === line.text) return;
      if (!rule.pattern.test(line.text)) {
        lastAlert = undefined;
        return;
      }
      lastAlert = { rule, ...line, bufferType: buffer.type };
      if (performance.now() < resizeAlertUntil && resizeAlert?.rule === rule &&
          resizeAlert.bufferType === buffer.type && resizeAlert.text === line.text) return;
      void playAndroidAlert(rule.serial);
    };
    const writeOutput = (data: Uint8Array) => {
      terminal.write(data, () => {
        if (disposed) return;
        parsedBatches++;
        if (!acknowledgementScheduled) {
          acknowledgementScheduled = true;
          void Promise.resolve().then(() => { acknowledgementScheduled = false; return acknowledgeOutput(); });
        }
        checkAndroidAlert();
      });
    };
    const drainPausedOutput = () => {
      for (const data of pausedOutput) writeOutput(data);
      pausedOutput.length = 0;
    };
    const waitForParsedOutput = () => new Promise<void>(resolve => {
      // 空写入的回调排在本轮已送入 xterm 的所有输出之后。
      finishOutputBarrier = resolve;
      terminal.write("", resolve);
    }).finally(() => { finishOutputBarrier = undefined; });
    const resumeOutput = () => {
      outputPaused = false;
      drainPausedOutput();
    };
    const visibleLayout = () => {
      const { clientWidth, clientHeight } = element;
      return clientWidth && clientHeight ? `${clientWidth}:${clientHeight}:${window.devicePixelRatio || 1}` : "";
    };
    let resizeViewport: { following: boolean; marker?: IMarker; wrapStart?: IMarker; viewportY: number } | undefined;
    let resizeViewportTimer: ReturnType<typeof setTimeout> | undefined;
    const releaseResizeViewport = () => {
      clearTimeout(resizeViewportTimer);
      resizeViewportTimer = undefined;
      resizeViewport?.marker?.dispose();
      resizeViewport?.wrapStart?.dispose();
      resizeViewport = undefined;
    };
    const resizeViewportLine = (buffer: IBuffer) => {
      if (!resizeViewport) return buffer.viewportY;
      const { following, marker, wrapStart, viewportY } = resizeViewport;
      if (following) return buffer.baseY;
      if (marker && !marker.isDisposed) return marker.line;
      if (wrapStart && !wrapStart.isDisposed) return wrapStart.line;
      return marker ? 0 : viewportY;
    };
    const restoreResizeViewport = () => {
      const buffer = terminal.buffer.active;
      if (!resizeViewport || disposed || exited || !shouldAutoResize.current || !visibleLayout() || buffer.type !== "normal") return;
      const target = Math.min(buffer.baseY, resizeViewportLine(buffer));
      if (buffer.viewportY !== target) terminal.scrollToLine(target);
    };
    const viewportSnapshot = () => {
      const { type, viewportY, baseY, length } = terminal.buffer.active;
      return { type, viewportY, baseY, length };
    };
    let lastOutputViewport = viewportSnapshot();
    const traceViewportAfterOutput = () => {
      const previous = lastOutputViewport;
      const current = viewportSnapshot();
      lastOutputViewport = current;
      if (previous.type !== current.type || previous.baseY > current.baseY || (previous.viewportY > 0 && current.viewportY === 0)) {
        console.debug(`[terminal] viewport changed id=${id}`, {
          previous, current, resizing, parsedBatches, anchor: resizeViewport?.marker?.line,
        });
      }
    };
    const replayViewport = isCodex ? trackCodexReplayViewport(terminal, () => {
      const buffer = terminal.buffer.active;
      const viewportY = resizeViewportLine(buffer);
      console.debug(`[terminal] erase scrollback id=${id} CSI 3 J`, viewportSnapshot());
      releaseResizeViewport();
      if (!explicitScrollbackErasePending && !clearScrollbackAfterCommand.current &&
          buffer.type === "normal" && buffer.baseY > 0 && visibleLayout()) {
        return Math.max(0, Math.min(buffer.baseY, viewportY));
      }
    }) : undefined;
    const cancelViewportRestore = () => {
      releaseResizeViewport();
      replayViewport?.cancel();
    };
    const onTerminalUserInput = () => {
      releaseResizeViewport();
      replayViewport?.followAfterInput();
    };
    // onData 也会收到 xterm 自动发送的协议应答。
    const userKey = terminal.onKey(onTerminalUserInput);
    const onTextInput = (event: InputEvent) => {
      if (event.data && event.inputType === 'insertText') onTerminalUserInput();
    };
    element.addEventListener('input', onTextInput, true);
    element.addEventListener('paste', onTerminalUserInput, true);
    const resizeGrid = ({ cols, rows }: { cols: number; rows: number }) => {
      if (usesConpty && isCodex && terminal.buffer.active.type === "normal") {
        // 普通屏幕由 Codex 重绘。备用屏幕活动时，允许普通缓冲区的历史记录重排。
        const windowsPty = terminal.options.windowsPty;
        try {
          // xterm 对低于 21376 的 ConPTY 兼容模式禁用重排。
          terminal.options.windowsPty = { ...windowsPty, buildNumber: 21375 };
          terminal.resize(cols, rows);
        } finally {
          terminal.options.windowsPty = windowsPty;
        }
        return;
      }
      if (!usesConpty || isCodex || !resizeWindowsShellPrompt(terminal, cols, rows)) terminal.resize(cols, rows);
    };
    const applyResize = async (layout: string) => {
      const proposed = fit.proposeDimensions();
      if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows) || sizeKey(proposed) === lastSize) return;
      outputPaused = true;
      try {
        await waitForParsedOutput();
        if (disposed || exited || !shouldAutoResize.current || windowResizeTimer !== undefined) return;
        if (panelDragging) {
          resizeAfterDrag = true;
          return;
        }
        const candidate = fit.proposeDimensions();
        if (visibleLayout() !== layout || (candidate && sizeKey(candidate) !== sizeKey(proposed))) {
          resizeAgain = true;
          return;
        }
        if (!candidate) return;
        const buffer = terminal.buffer.active;
        const viewportY = buffer.viewportY;
        const following = viewportY >= buffer.baseY;
        releaseResizeViewport();
        let viewport: typeof resizeViewport;
        if (buffer.type === "normal") {
          viewport = { following, viewportY };
          if (!following) {
            const cursorLine = buffer.baseY + buffer.cursorY;
            viewport.marker = terminal.registerMarker(viewportY - cursorLine);
            if (candidate.cols > terminal.cols) {
              // 拉宽可能合并续行，保留同一逻辑行的首行作为备用锚点。
              let wrapStart = viewportY;
              while (wrapStart > 0 && buffer.getLine(wrapStart)?.isWrapped) wrapStart--;
              if (wrapStart !== viewportY) viewport.wrapStart = terminal.registerMarker(wrapStart - cursorLine);
            }
          }
        }
        resizeViewport = viewport;
        const previousSize = { cols: terminal.cols, rows: terminal.rows };
        // 重排可能移动已提醒的行，PTY 也可能在调整完成后分批重绘同一段内容。
        resizeAlert = lastAlert ?? (performance.now() < resizeAlertUntil ? resizeAlert : undefined);
        resizeAlertUntil = Infinity;
        try {
          resizeGrid(candidate);
          if (usesConpty && isCodex) restoreResizeViewport();
          updateAlertPreview();
          if (lastAlert?.bufferType === terminal.buffer.active.type) {
            const line = readAlertLine(terminal.buffer.active, lastAlert.rule.fromBottom);
            if (line?.text === lastAlert.text) lastAlert.row = line.row;
          }
          const size = dimensions();
          try {
            console.debug(`[terminal] resize begin id=${id} layout=${layout} grid=${lastSize}->${sizeKey(size)} received=${receivedBatches} parsed=${parsedBatches}`);
            const pendingResize = terminalInvoke("resize_terminal", size);
            // 网格已更新，继续解析并确认输出，避免 PTY 调整尺寸时等待输出管道腾出空间。
            resumeOutput();
            await pendingResize;
            lastSize = sizeKey(size);
            console.debug(`[terminal] resize acknowledged id=${id} grid=${lastSize} received=${receivedBatches} parsed=${parsedBatches}`);
          } catch (error) {
            if (!disposed) resizeGrid(previousSize);
            report(error);
          } finally {
            resizeAlertUntil = performance.now() + RESIZE_REDRAW_GRACE_MS;
            resumeOutput();
          }
          if (disposed) return;
          await waitForParsedOutput();
          restoreResizeViewport();
        } finally {
          if (viewport && resizeViewport === viewport) {
            // PTY 确认调整尺寸后，Codex 的重绘仍可能分批到达。
            if (usesConpty && isCodex) resizeViewportTimer = setTimeout(releaseResizeViewport, RESIZE_REDRAW_GRACE_MS);
            else releaseResizeViewport();
          }
        }
      } finally {
        resumeOutput();
      }
    };
    const resize = () => {
      if (disposed || exited || !started || !shouldAutoResize.current || !fontsReady || !visibleLayout() || windowResizeTimer !== undefined) return;
      if (panelDragging) { resizeAfterDrag = true; return; }
      if (resizing) { resizeAgain = true; return; }
      if (resizeFrame) return;
      let previousLayout = "";
      const measure = () => {
        resizeFrame = 0;
        if (disposed || exited || !shouldAutoResize.current || windowResizeTimer !== undefined) return;
        if (panelDragging) { resizeAfterDrag = true; return; }
        const layout = visibleLayout();
        if (!layout) return;
        if (layout !== previousLayout) {
          previousLayout = layout;
          resizeFrame = requestAnimationFrame(measure);
          return;
        }
        resizing = true;
        void applyResize(layout).catch(report).finally(() => {
          resizing = false;
          if (resizeAgain) {
            resizeAgain = false;
            resize();
          }
        });
      };
      resizeFrame = requestAnimationFrame(measure);
    };
    const onWindowResize = () => {
      if (!shouldAutoResize.current) return;
      // 系统窗口拖动不会触发应用内的分隔条事件，等窗口尺寸稳定后再更新 PTY。
      clearTimeout(windowResizeTimer);
      windowResizeTimer = setTimeout(() => {
        windowResizeTimer = undefined;
        resize();
      }, WINDOW_RESIZE_SETTLE_MS);
    };
    const onPanelDrag = (event: Event) => {
      panelDragging = (event as CustomEvent<boolean>).detail === true;
      if (!panelDragging && resizeAfterDrag) {
        resizeAfterDrag = false;
        resize();
      }
    };
    window.addEventListener("terminal-panel-drag", onPanelDrag);
    if (usesConpty && isCodex) window.addEventListener("resize", onWindowResize);
    autoFitRef.current = resize;
    // 等待字体就绪并取得三次相同且可见的布局采样后，再打开 PTY。
    let finishLayout: (() => void) | undefined;
    const layoutReady = new Promise<void>(resolve => { finishLayout = resolve; });
    let stableFrames = 0;
    let previousLayout = "";
    const confirmLayout = () => {
      if (disposed) return;
      const layout = `${element.clientWidth}:${element.clientHeight}`;
      stableFrames = element.clientWidth && element.clientHeight && layout === previousLayout ? stableFrames + 1 : 0;
      previousLayout = layout;
      if (stableFrames >= 2) {
        fit.fit();
        updateAlertPreview();
        finishLayout?.();
      }
      else layoutFrame = requestAnimationFrame(confirmLayout);
    };
    let layoutFrame = 0;
    const checkLayout = () => { layoutFrame = requestAnimationFrame(confirmLayout); };
    void (document.fonts?.ready ?? Promise.resolve()).then(() => { if (!disposed) { fontsReady = true; checkLayout(); } });
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = packet => {
      if (disposed) return;
      if (packet.byteLength > 0) {
        receivedBatches++;
        const data = new Uint8Array(packet);
        if (receivedBatches % 32 === 1) console.debug(`[terminal] output received id=${id} received=${receivedBatches} parsed=${parsedBatches} bytes=${data.byteLength}`);
        if (outputPaused) pausedOutput.push(data);
        else writeOutput(data);
      } else {
        exited = true;
        cancelViewportRestore();
        void releaseProxy();
        onExitRef.current?.(session.id);
      }
    };

    const releaseProxy = () => remoteId ? Promise.resolve() : invoke<void>("codex_proxy_stop", { sessionId: id }).catch(report);
    const captureWorkspaceRoot = useWorkspaceStore.getState().rootPath;
    const submissionListener = !remoteId
      ? listen<{ sessionId: string; root?: string; message?: string; error?: string }>("codex-commit-draft", event => {
        const { sessionId, root, message, error } = event.payload;
        if (root && message !== undefined) receiveCommitDraft(root, message);
        if (sessionId === id && !disposed) setCommitCaptureNotice(error ? `无法写入 Codex 提交说明：${error}` : '');
      }) : Promise.resolve(() => {});
    const start = layoutReady.then(async () => {
      if (disposed) return;
      try {
        const command = remoteId && /^\s*codex\s*$/i.test(session.command) ? 'codex --no-alt-screen' : session.command;
        await submissionListener;
        if (disposed) return;
        if (visibleLayout()) fit.fit();
        const initialSize = dimensions();
        lastSize = sizeKey(initialSize);
        startRequested = true;
        await terminalInvoke("start_terminal", { ...launchSession, command, browserAutomation: session.icon === "codex-browser", workspaceRoot: captureWorkspaceRoot && !isRemotePath(captureWorkspaceRoot) ? captureWorkspaceRoot : null, ...initialSize, onEvent: channel });
        started = true;
        if (disposed) {
          await terminalInvoke("close_terminal", { id });
        } else {
          resize();
          // TUI 程序可能在 start_terminal 完成前查询终端。
          // 在此期间保留 xterm 的回复，避免启动停滞。
          const initialInput = pendingInput.splice(0).join("");
          if (initialInput) queueInput(initialInput);
          pasteWhenReady();
        }
      } catch (e) {
        report(e);
      } finally {
        if (!started || disposed || exited) await releaseProxy();
      }
    });
    focusWhenReady.current = start.then(() => started && !disposed ? focusTerminal : undefined);

    const input = terminal.onData(data => {
      if (disposed) return;
      const interrupt = data.includes('\x03');
      if (!remoteId && interrupt) traceInputUntil = performance.now() + INPUT_TRACE_DURATION_MS;
      if (!remoteId && performance.now() < traceInputUntil) {
        console.info(`Terminal xterm input id=${id} utf16_units=${data.length} interrupt=${interrupt} started=${started} exited=${exited}`);
      }
      if (exited) {
        terminal.write(data.replace(/\r/g, "\r\n"));
        return;
      }
      if (!started) {
        if (startRequested) pendingInput.push(data);
        else terminal.write(data.replace(/\r/g, "\r\n"));
        return;
      }
      if (data === '\r' && !historySubmission) {
        const command = readCommand();
        if (/^\s*(?:cls|clear)\s*$/i.test(command ?? '')) clearScrollbackAfterCommand.current = true;
        if (command?.trim()) {
          void invoke<string[]>("save_terminal_history", { command }).then(entries => {
            if (!disposed) { setHistory(entries); setHistoryError(''); }
          }).catch(error => { if (!disposed) setHistoryError(String(error)); });
        }
      }
      if (data.includes('\r') || interrupt || data.includes('\x1b')) setQuery('');
      // Enter 也会提交历史条目和粘贴的命令，仅靠本地按键
      // 缓冲无法判断应用是否有命令需要执行。
      queueInput(data);
    });

    fillHistory.current = (command, execute = false) => {
      if (!started || disposed || exited) return;
      const current = readCommand();
      if (current === undefined || current !== queryRef.current) return;
      const powershell = !remoteId && !/bash|zsh|fish|\bwsl\b/i.test(session.command) && navigator.userAgent.includes('Windows');
      onTerminalUserInput();
      terminal.input(powershell ? '\x01' : '\x05\x15', true);
      terminal.paste(command);
      if (execute) {
        // PTY 回显是异步的，因此直接持久化选中的命令，
        // 不在本次 Enter 时读取此前渲染的行。
        void invoke<string[]>("save_terminal_history", { command }).then(entries => {
          if (!disposed) { setHistory(entries); setHistoryError(''); }
        }).catch(error => { if (!disposed) setHistoryError(String(error)); });
        historySubmission = true;
        try { terminal.input('\r', true); } finally { historySubmission = false; }
      }
      setQuery('');
      focusTerminal();
    };

    return () => {
      disposed = true;
      void submissionListener.then(unlisten => unlisten());
      finishLayout?.();
      cancelAnimationFrame(layoutFrame);
      cancelAnimationFrame(resizeFrame);
      clearTimeout(windowResizeTimer);
      releaseResizeViewport();
      clearTimeout(historyClickTimer.current);
      finishOutputBarrier?.();
      pausedOutput.length = 0;
      updateVisibility.current = () => {};
      fillHistory.current = () => {};
      parsedOutput.dispose();
      replayViewport?.dispose();
      cwdReport?.dispose();
      colorQueries.forEach(query => query.dispose());
      unsubscribeAlertPreview();
      element.removeEventListener('wheel', wheel, true);
      element.removeEventListener('keydown', onScrollKey, true);
      element.removeEventListener('pointerdown', onScrollbarPointer, true);
      removeClipboardListener();
      removeDropListeners();
      window.clearTimeout(linkClickTimer);
      window.removeEventListener('keydown', updateLinkModifier);
      window.removeEventListener('keyup', updateLinkModifier);
      window.removeEventListener('blur', clearLinkHover);
      element.removeEventListener('mousemove', updateLinkModifier);
      element.removeEventListener('compositionstart', compositionStart, true);
      element.removeEventListener('compositionend', compositionEnd, true);
      element.removeEventListener('input', onTextInput, true);
      element.removeEventListener('paste', onTerminalUserInput, true);
      element.removeEventListener("mousedown", onTerminalMouseDown, true);
      window.removeEventListener("keydown", onAltKey);
      window.removeEventListener("keyup", onAltKey);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("terminal-panel-drag", onPanelDrag);
      window.removeEventListener("resize", onWindowResize);
      setAltCursor(false);
      linkProvider.dispose();
      redrawWrappedLinkOnScroll.dispose();
      clearWrappedLinkOnResize.dispose();
      wrappedLinkUnderline.remove();
      input.dispose();
      userKey.dispose();
      themeObserver.disconnect();
      terminal.dispose();
      focusWhenReady.current = null;
      void start.then(async () => {
        try {
          if (started && !exited) await terminalInvoke("close_terminal", { id });
        } catch { /* 终端可能已经退出。 */ }
        finally { await releaseProxy(); }
      });
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- cwd 会随 shell 报告动态更新，不应销毁 PTY。
  }, [session.id, session.name, session.command, session.remoteId, session.initialPaste]);

  useEffect(() => {
    updateVisibility.current();
  }, [active]);

  useEffect(() => {
    if (!focusRequest) return;
    let cancelled = false;
    let frame: number | undefined;
    void focusWhenReady.current?.then(focus => {
      if (cancelled) return;
      frame = requestAnimationFrame(() => {
        const terminal = useTerminalStore.getState();
        const layout = useLayoutStore.getState();
        if (terminal.focusRequest !== focusRequest || terminal.activeSessionId !== session.id
          || !layout.bottomPanelVisible || layout.bottomPanelTab !== "terminal") return;
        useTerminalStore.setState({ focusRequest: null });
        focus?.();
      });
    });
    return () => {
      cancelled = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [focusRequest, session.id]);

  useEffect(() => {
    const element = host.current;
    if (!active || !autoResize || !element) return;
    const observer = new ResizeObserver(() => autoFitRef.current());
    observer.observe(element);
    autoFitRef.current();
    return () => observer.disconnect();
  }, [active, autoResize]);

  return (
    <>
      <div data-terminal-drop-target data-session-id={session.id} style={{ display: active ? "flex" : "none" }} className="terminal-pane w-full flex-col p-2">
        {draggingFiles && <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-ide-accent bg-ide-bg/80" role="status">松开后将文件完整路径插入终端</div>}
        <div ref={host} onKeyDown={event => event.stopPropagation()} className="terminal-host flex-1 w-full overflow-hidden" />
        {copyFailed && <div role="alert" className="absolute bottom-3 left-3 z-10 rounded-sm bg-ide-panel-bg px-3 py-2 text-ui-sm/4 text-ide-status-red">
          复制失败，请重试。<button type="button" className="ml-2 hover:underline" onClick={() => setCopyFailed(false)}>关闭</button>
        </div>}
        {matches.length > 0 && <div className="terminal-history-surface terminal-history-candidates flex flex-col" style={{ "--terminal-history-transparency": `${historyTransparency}%` } as React.CSSProperties} aria-label="命令历史候选">
          <div className="mb-1 flex shrink-0 justify-between text-ui-base font-medium text-ide-text-primary"><span>命令历史 · 单击回填，双击执行</span><span>{matches.length} 条</span></div>
          <div className="min-h-0 max-h-36 overflow-y-auto">
            {matches.map(match => <div key={match.command} className="group flex min-w-0 items-center rounded-sm hover:bg-ide-hover focus-within:bg-ide-selection-subtle">
              <button type="button" title={match.command}
                onMouseDown={event => event.preventDefault()} onClick={event => {
                  clearTimeout(historyClickTimer.current);
                  if (event.detail > 1) return;
                  historyClickTimer.current = setTimeout(() => fillHistory.current(match.command), 350);
                }} onDoubleClick={event => {
                  // Chromium 可能在 dblclick 之后才送达首次点击的延迟回调，
                  // 此处取消该回调，避免将不完整的输入恢复到
                  // 正在执行的命令之上。
                  event.preventDefault();
                  event.stopPropagation();
                  clearTimeout(historyClickTimer.current);
                  fillHistory.current(match.command, true);
                }}
                className="min-w-0 flex-1 truncate rounded-sm px-2 py-0.5 text-left font-mono text-ui-sm/4 text-ide-text-primary focus:outline-none">
                {Array.from(match.command).map((char, index, chars) => {
                  const offset = chars.slice(0, index).join('').length;
                  return match.indices.includes(offset) ? <mark key={index} className="bg-transparent text-ide-status-yellow">{char}</mark> : char;
                })}
              </button>
              <button type="button" title="删除命令历史" aria-label={`删除命令历史：${match.command}`}
                onMouseDown={event => event.preventDefault()} onClick={event => {
                  event.stopPropagation();
                  clearTimeout(historyClickTimer.current);
                  void invoke<string[]>("delete_terminal_history", { command: match.command }).then(entries => {
                    setHistory(entries);
                    setHistoryError('');
                  }).catch(error => setHistoryError(String(error)));
                }}
                className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ide-text-secondary opacity-0 hover:bg-ide-danger/20 hover:text-ide-status-red focus:opacity-100 focus:outline-none group-hover:opacity-100">
                <Trash2 size={14} />
              </button>
            </div>)}
          </div>
        </div>}
        {commitCaptureNotice && <div role="status" className="shrink-0 text-ui-sm/4 text-ide-status-yellow">{commitCaptureNotice}</div>}
        {historyError && <div role="status" className="shrink-0 text-ui-sm/4 text-ide-status-yellow" title={historyError}>命令历史读取或保存失败</div>}
      </div>
    </>
  );
}
