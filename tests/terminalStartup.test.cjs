const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const cwdContext = { exports: {}, URL };
const cwdSource = fs.readFileSync(`${__dirname}/../src/features/terminal/utils/terminalCwd.ts`, 'utf8');
vm.runInNewContext(ts.transpileModule(cwdSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
} }).outputText, cwdContext);
const replayContext = { exports: {} };
const replaySource = fs.readFileSync(`${__dirname}/../src/features/terminal/utils/codexReplayViewport.ts`, 'utf8');
vm.runInNewContext(ts.transpileModule(replaySource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
} }).outputText, replayContext);

test('closing the selected terminal cancels its focus request and selects the remaining session', async () => {
  let nextId = 0;
  const modules = {
    zustand: require('zustand'),
    'zustand/middleware': require('zustand/middleware'),
    '@/utils/globalSettings': { globalJsonStorage: { getItem: () => null, setItem() {} } },
    '@tauri-apps/api/core': { invoke: async () => {} },
    '@/features/workspace/utils/remote': { isRemotePath: () => false },
    './androidAlertStore': { useAndroidAlertStore: { getState: () => ({ rule: null }) } },
  };
  const context = { exports: {}, require: name => modules[name], crypto: { randomUUID: () => String(++nextId) } };
  const source = fs.readFileSync(`${__dirname}/../src/stores/terminalStore.ts`, 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText, context);
  const { getState } = context.exports.useTerminalStore;
  const { createSession, removeSession, setActiveSessionId, profiles: [shell] } = getState();
  await createSession(shell, null);
  const firstId = getState().activeSessionId;
  getState().updateSessionCwd(firstId, String.raw`C:\Users\user\Desktop\NexusDesk`);
  assert.equal(getState().sessions[0].cwd, String.raw`C:\Users\user\Desktop\NexusDesk`, 'shell cwd reports update the terminal session');
  await createSession(shell, null);
  const secondId = getState().activeSessionId;
  const launchRequest = getState().focusRequest;
  assert.equal(launchRequest.sessionId, secondId);
  setActiveSessionId(secondId);
  assert.notEqual(getState().focusRequest, launchRequest, 'clicking the selected terminal requests focus again');
  removeSession(secondId);
  assert.equal(getState().activeSessionId, firstId);
  assert.equal(getState().focusRequest, null);
});

test('Android alert uses saved volume and counts wrapped terminal output as one line', async () => {
  let storedVolume = null;
  const calls = [];
  const modules = {
    '@tauri-apps/api/core': { invoke: async (command, args) => calls.push([command, args.serial, args.volumePercent]) },
    '@/utils/globalSettings': { settingsStorage: { getItem: () => storedVolume } },
    zustand: { create: initialize => {
      let state = initialize();
      return { getState: () => state, setState: changes => { state = { ...state, ...changes }; } };
    } },
  };
  const context = { exports: {}, require: name => modules[name] };
  const source = fs.readFileSync(`${__dirname}/../src/stores/androidAlertStore.ts`, 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText, context);
  const { playAndroidAlert, readAlertLine } = context.exports;
  await playAndroidAlert('phone');
  storedVolume = '0.3';
  await playAndroidAlert('phone');
  await playAndroidAlert('phone', 10);
  await playAndroidAlert('phone', 30);
  storedVolume = '75.5';
  await playAndroidAlert('phone');
  assert.deepEqual(calls.map(call => call[2]), [1, 1, 10, 30, 75.5]);
  assert.ok(calls.every(([command, serial]) => command === 'android_play_alert' && serial === 'phone'));
  const rows = ['Old output', 'Build ', 'done', 'PS>', ''];
  const buffer = {
    length: rows.length,
    getLine: index => ({
      isWrapped: index === 2,
      translateToString: trim => trim ? rows[index].trimEnd() : rows[index],
    }),
  };
  assert.deepEqual({ ...readAlertLine(buffer, 1) }, { row: 3, text: 'PS>' });
  assert.deepEqual({ ...readAlertLine(buffer, 2) }, { row: 1, text: 'Build done' });
  assert.equal(readAlertLine(buffer, 4), undefined);
});

test('terminal preserves startup and releases proxy when closed', async () => {
  const effects = [];
  const writes = [];
  const acknowledgements = [];
  const androidAlerts = [];
  let alertState = { rule: null, previewTarget: null, previewText: undefined };
  let previewListener;
  let sampleText = 'Build done';
  let sampleRow = 5;
  let now = 0;
  const setAlertState = changes => {
    const previous = alertState;
    alertState = { ...alertState, ...changes };
    previewListener?.(alertState, previous);
  };
  const stops = [];
  const parsed = [];
  const output = [];
  const screenClears = [];
  const viewportDiagnostics = [];
  let terminal, channel, finishStart;
  const focusCalls = [];
  const cwdReports = [];
  const terminalState = {
    historyTransparency: 0,
    activeSessionId: 'session',
    focusRequest: null,
    updateSessionCwd: (id, cwd) => cwdReports.push([id, cwd]),
  };
  const starts = [];
  const sizes = [];
  const startSizes = [];
  const observers = [];
  const root = { dataset: { theme: 'dark' } };
  const themeObservers = new Set();
  const windowHandlers = new Map();
  let finishResize;
  let holdResize = false;
  let holdWrite = false;
  let finishWrite;
  const frames = new Map();
  let frameId = 0;
  let generatedId = 0;
  const flushLayout = async () => {
    await Promise.resolve();
    for (let i = 0; i < 3; i++) {
      const batch = [...frames.values()]; frames.clear(); batch.forEach(callback => callback());
    }
    await new Promise(resolve => setImmediate(resolve));
  };
  const wheelHandlers = [];
  const inputHandlers = { compositionstart: [], compositionend: [], paste: [] };
  const element = {
    clientWidth: 800, clientHeight: 400, toggleAttribute() {}, querySelector: () => null,
    addEventListener(type, handler) {
      if (type === 'wheel') wheelHandlers.push(handler);
      inputHandlers[type]?.push(handler);
    },
    removeEventListener() {},
  };
  class MockTerminal {
    options = {};
    oscHandlers = new Map();
    csiHandlers = new Map();
    pendingParsed = 0;
    barriers = [];
    constructor(options) {
      terminal = this; this.options = { scrollOnUserInput: true, ...options };
      this.buffer = { active: { type: 'normal', baseY: 100, viewportY: 100, cursorY: 0, length: 124, getLine: row => ({ translateToString: () => this.lines?.[row] ?? '' }) } };
      this.cols = 80; this.rows = 24;
      this.parser = {
        registerOscHandler: (identifier, handler) => {
          this.oscHandlers.set(identifier, handler);
          return { dispose: () => this.oscHandlers.delete(identifier) };
        },
        registerCsiHandler: ({ final }, handler) => {
          this.csiHandlers.set(final, handler);
          return { dispose: () => this.csiHandlers.delete(final) };
        },
      };
    }
    onWriteParsed(handler) { this.parsed = handler; return { dispose() {} }; }
    onKey(handler) { this.keyInput = handler; return { dispose() {} }; }
    onScroll() { return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    attachCustomKeyEventHandler(handler) { this.keys = handler; }
    refresh(first, last) { this.refreshedRows = [first, last]; }
    resize(cols, rows) {
      this.windowsPtyDuringResize = this.options.windowsPty;
      this.cols = cols;
      this.rows = rows;
    }
    scrollToBottom() { this.buffer.active.viewportY = this.buffer.active.baseY; }
    scrollToLine(line) { this.buffer.active.viewportY = line; }
    registerMarker(offset) {
      const { baseY, cursorY } = this.buffer.active;
      this.marker = { line: baseY + cursorY + offset, isDisposed: false, dispose() { this.isDisposed = true; this.line = -1; } };
      return this.marker;
    }
    scrollLines(lines) { this.scrolled = (this.scrolled ?? 0) + lines; }
    unicode = {};
    loadAddon(addon) { addon.activate?.(this); } open() {} focus() { focusCalls.push(this); } dispose() {}
    registerLinkProvider(provider) { this.links = provider; return { dispose() {} }; }
    onData(handler) { this.data = handler; return { dispose() {} }; }
    input(data) { this.data(data); }
    write(bytes, callback) {
      if (typeof bytes === 'string') {
        if (bytes) screenClears.push(bytes);
        if (callback && this.pendingParsed) this.barriers.push(callback);
        else callback?.();
        return;
      }
      output.push(Array.from(bytes));
      if (bytes[0] === 27) this.data('\x1b[1;1R');
      if (callback) {
        this.pendingParsed++;
        parsed.push(() => {
          callback();
          if (!--this.pendingParsed) this.barriers.splice(0).forEach(finish => finish());
        });
      }
    }
    writeln() {} hasSelection() { return false; }
  }
  const mocks = {
    '@/stores/workspaceStore': { useWorkspaceStore: { getState: () => ({ rootPath: '/work' }) } },
    '@/features/terminal/utils/codexReplayViewport': replayContext.exports,
    '@/features/workspace/utils/remote': { isRemotePath: () => false },
    '@tauri-apps/api/event': { listen: async () => () => {} },
    '@/stores/layoutStore': { useLayoutStore: { getState: () => ({ bottomPanelVisible: true, bottomPanelTab: 'terminal' }) } },
    '@/stores/terminalStore': { useTerminalStore: Object.assign(selector => selector(terminalState), {
      getState: () => terminalState,
      setState: changes => Object.assign(terminalState, changes),
    }) },
    '@/stores/androidAlertStore': {
      useAndroidAlertStore: {
        getState: () => alertState,
        setState: setAlertState,
        subscribe(listener) { previewListener = listener; return () => { previewListener = undefined; }; },
      },
      readAlertLine: (_, offset) => offset === 2 && sampleText !== undefined
        ? { row: sampleRow, text: sampleText } : undefined,
      playAndroidAlert: serial => androidAlerts.push(serial),
    },
    react: { useRef: value => ({ current: value === null ? element : value }), useState: value => [value, () => {}], useEffect: effect => effects.push(effect) },
    '@/features/terminal/utils/terminalHistory': { matchTerminalHistory: () => [], terminalPromptInput: () => undefined },
    '@/features/terminal/utils/terminalCwd': cwdContext.exports,
    '@/features/terminal/utils/terminalLinks': {
      terminalBufferFileLinks: (_buffer, line, _cols, _recoverWindowsWrap, includeSourcePaths) => {
        if (line !== 2) return [];
        const links = [{ text: 'C:/work/readme.md', range: { start: { x: 1, y: 2 }, end: { x: 17, y: 2 } } }];
        if (includeSourcePaths) {
          links.push({ text: 'src/main.ts:20:3', source: true, range: { start: { x: 19, y: 2 }, end: { x: 34, y: 2 } } });
        }
        return links;
      },
    },
    '@/features/speech/utils/speechTarget': { getSpeechTarget: () => null, setSpeechTarget() {} },
    'react/jsx-runtime': { jsx() {}, jsxs() {} },
    '@tauri-apps/api/core': {
      Channel: class { constructor() { channel = this; } },
      invoke: async (command, args) => {
        if (command === 'codex_proxy_stop') { stops.push(args.sessionId); return; }
        if (command === 'load_terminal_history') return [];
        if (command === 'start_terminal') {
          starts.push(args.id);
          startSizes.push(args);
          channel.onmessage(Uint8Array.of(27, 91, 54, 110).buffer);
          await new Promise(resolve => { finishStart = resolve; });
        } else if (command === 'write_terminal') {
          writes.push(args.data);
          if (holdWrite) await new Promise(resolve => { finishWrite = resolve; });
        }
        else if (command === 'acknowledge_terminal_output') acknowledgements.push(args.parsedBatches);
        else if (command === 'resize_terminal') {
          sizes.push(args);
          if (holdResize) await new Promise(resolve => { finishResize = resolve; });
        }
      },
    },
    '@xterm/xterm': { Terminal: MockTerminal },
    '@xterm/addon-fit': { FitAddon: class {
      activate(instance) { this.terminal = instance; }
      proposeDimensions() { return { cols: Math.floor(element.clientWidth / 10), rows: Math.floor(element.clientHeight / 20) }; }
      fit() {
        const { cols, rows } = this.proposeDimensions();
        this.terminal.resize(cols, rows);
      }
    } },
    '@xterm/addon-unicode11': { Unicode11Addon: class {} },
  };
  const context = {
    performance: { now: () => now },
    console: { info() {}, warn() {}, error() {}, debug: (...args) => viewportDiagnostics.push(args) },
    navigator: { userAgent: 'Windows' },
    getComputedStyle(host) {
      assert.equal(host, element);
      if (root.dataset.theme === 'light') {
        return { getPropertyValue: name => ({
          '--ide-bg': ' #f4f6f8',
          '--ide-text-primary': ' #17212b',
          '--ide-terminal-selection-bg': ' #b9d5ff',
          '--ide-terminal-bright-cyan': ' #00545c',
        })[name] ?? '' };
      }
      return { getPropertyValue: name => ({
        '--ide-font-ui-base': '13px',
        '--ide-bg': ' #2b2d30',
        '--ide-text-primary': ' #dfe1e5',
        '--ide-fg': ' #a9b7c6',
        '--ide-terminal-selection-bg': ' #4b5054',
        '--ide-terminal-black': ' #c5c8c6',
        '--ide-terminal-bright-cyan': ' #a1e8ee',
        '--ide-terminal-bright-white': ' #ffffff',
      })[name] ?? '' };
    },
    exports: {}, require: name => mocks[name] ?? {},
    crypto: { randomUUID: () => `test-${++generatedId}` },
    window: { clearTimeout, setTimeout,
      addEventListener(type, handler) {
        if (!windowHandlers.has(type)) windowHandlers.set(type, new Set());
        windowHandlers.get(type).add(handler);
      },
      removeEventListener(type, handler) { windowHandlers.get(type)?.delete(handler); },
    }, setTimeout, clearTimeout,
    document: { documentElement: root, createElement: () => ({ setAttribute() {}, replaceChildren() {}, remove() {}, style: {} }), fonts: { ready: Promise.resolve(), addEventListener() {}, removeEventListener() {} } },
    requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: id => frames.delete(id),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target, options) {
        assert.equal(target, root);
        assert.equal(options.attributes, true);
        assert.deepEqual(Array.from(options.attributeFilter), ['data-theme']);
        themeObservers.add(this.callback);
      }
      disconnect() { themeObservers.delete(this.callback); }
    },
    ResizeObserver: class { constructor(callback) { observers.push(callback); } observe() {} disconnect() {} },
  };
  const source = fs.readFileSync(`${__dirname}/../src/components/layout/TerminalSession.tsx`, 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText, context);
  context.exports.TerminalSession({ session: { id: 'session', command: 'codex', cwd: '/work' }, active: true, autoResize: true });
  const cleanupEffects = effects.map(effect => effect()).filter(dispose => typeof dispose === 'function');
  const cleanup = () => cleanupEffects.forEach(dispose => dispose());
  assert.equal(terminal.options.fontSize, 14);
  assert.equal(terminal.options.minimumContrastRatio, 4.5);
  assert.equal(terminal.options.theme.background, '#2b2d30');
  assert.equal(terminal.options.theme.foreground, '#dfe1e5');
  assert.equal(terminal.options.theme.cursor, '#a9b7c6');
  assert.equal(terminal.options.theme.selectionBackground, '#4b5054');
  assert.equal(terminal.options.theme.black, terminal.options.theme.background);
  assert.equal(terminal.options.theme.brightCyan, '#a1e8ee');
  assert.equal(terminal.options.theme.brightWhite, '#ffffff');
  assert.equal(terminal.options.windowsPty.backend, 'conpty', 'local Windows PTY uses ConPTY resize and reflow compatibility');
  assert.equal(terminal.oscHandlers.get(7)('file:///C:/Users/user/Desktop/NexusDesk'), true);
  for (const identifier of [10, 11]) {
    const handleColor = terminal.oscHandlers.get(identifier);
    assert.equal(handleColor('?'), true, 'local Windows Codex consumes color queries before xterm replies');
    assert.equal(handleColor('#123456'), false, 'xterm still handles color changes');
  }
  assert.deepEqual(cwdReports, [['session', String.raw`C:\Users\user\Desktop\NexusDesk`]], 'OSC 7 updates the active local session cwd');
  assert.equal(terminal.options.altClickMovesCursor, false, 'Alt-click cannot reposition the terminal cursor');
  assert.equal(terminal.keys({ type: 'keydown', key: 'Alt', altKey: true }), false, 'Alt does not activate xterm selection mode');
  assert.equal(terminal.keys({ type: 'keyup', key: 'Alt', altKey: false }), false, 'Alt release does not activate xterm selection mode');
  assert.match(fs.readFileSync(`${__dirname}/../src/App.css`, 'utf8'), /\.terminal-host \.xterm\.column-select\.focus\s*\{\s*cursor:\s*var\(--ide-text-pointer\)\s*!important;/, 'xterm column-select state keeps a text pointer under Alt+Ctrl');
  let prevented = 0, stopped = 0;
  const wheel = { deltaY: -3, deltaMode: 1, preventDefault() { prevented++; }, stopPropagation() { stopped++; } };
  wheelHandlers[0](wheel);
  assert.equal(terminal.scrolled, -3, 'Codex wheel scrolls history instead of sending mouse input');
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);
  terminal.buffer.active.type = 'alternate';
  wheelHandlers[0](wheel);
  assert.equal(terminal.scrolled, -3, 'alternate-screen applications retain their own wheel handling');
  terminal.buffer.active.type = 'normal';
  wheelHandlers[0]({ ...wheel, ctrlKey: true });
  assert.equal(terminal.scrolled, -3, 'Ctrl+wheel remains available for zoom');
  assert.equal(starts.length, 0, "PTY waits for stable visible layout");
  element.clientWidth = 960;
  await flushLayout();
  assert.equal(startSizes[0].pixelWidth, 960, "startup uses settled container pixels");
  assert.equal(startSizes[0].command, 'codex', 'local startup passes the original command to Rust');
  assert.equal(startSizes[0].workspaceRoot, '/work');
  assert.deepEqual(writes, [], 'probe reply waits until the backend registers its session');
  assert.deepEqual(acknowledgements, [], 'receipt alone does not release backend capacity');
  setAlertState({ previewTarget: { sessionId: 'session', fromBottom: 2 } });
  assert.equal(alertState.previewText, 'Build done', 'selecting a preview reads the existing buffer');
  sampleText = 'Build done again';
  terminal.parsed();
  assert.equal(alertState.previewText, 'Build done again', 'new output refreshes the preview');
  assert.deepEqual(androidAlerts, [], 'preview does not play an alert');
  setAlertState({ rule: { sessionId: 'session', fromBottom: 2, pattern: /again$/, serial: 'phone' } });
  parsed.shift()();
  await Promise.resolve();
  assert.deepEqual(acknowledgements, [1], 'only parsed output releases backend capacity');
  assert.deepEqual(androidAlerts, ['phone'], 'parsed output matching the selected line triggers a phone alert');
  const finishFirst = finishStart;
  const firstChannel = channel;
  const firstTerminal = terminal;
  const nextEffect = effects.length;
  terminalState.activeSessionId = 'second';
  terminalState.focusRequest = { sessionId: 'second' };
  context.exports.TerminalSession({ session: { id: 'second', command: 'codex', cwd: '/work' }, active: true, focusRequest: terminalState.focusRequest, autoResize: false });
  const cleanupSecondEffects = effects.slice(nextEffect).map(effect => effect()).filter(dispose => typeof dispose === 'function');
  const secondTerminal = terminal;
  const cleanupSecond = () => cleanupSecondEffects.forEach(dispose => dispose());
  await flushLayout();
  assert.equal(starts.length, 2, 'a pending PTY startup must not block another session');
  assert.deepEqual(focusCalls, [], 'focus waits for the requested terminal to start');
  await new Promise(resolve => setTimeout(resolve, 0));
  finishStart();
  finishFirst();
  terminal = firstTerminal;
  await new Promise(resolve => setImmediate(resolve));
  await flushLayout();
  assert.deepEqual(focusCalls, [secondTerminal], 'only the session with an explicit request receives focus');
  assert.equal(terminalState.focusRequest, null, 'the focus request is consumed once');
  root.dataset.theme = 'light';
  for (const updateTheme of themeObservers) updateTheme();
  for (const sessionTerminal of [firstTerminal, secondTerminal]) {
    const { theme } = sessionTerminal.options;
    assert.equal(theme.background, '#f4f6f8');
    assert.equal(theme.foreground, '#17212b');
    assert.equal(theme.selectionBackground, '#b9d5ff');
    assert.equal(theme.brightCyan, '#00545c');
    assert.equal(theme.black, theme.background);
    assert.deepEqual(sessionTerminal.refreshedRows, [0, sessionTerminal.rows - 1]);
  }
  assert.deepEqual(writes, ['\x1b[1;1R', '\x1b[1;1R'], 'startup probe reply reaches the PTY');
  terminal.buffer.active.type = 'alternate';
  assert.equal(terminal.keys({ type: 'keydown', ctrlKey: true, key: 'a' }), true);
  const enter = { type: 'keydown', key: 'Enter', preventDefault() {} };
  assert.equal(terminal.keys(enter), true, 'plain Enter stays on the xterm input path');
  assert.equal(terminal.keys({ ...enter, shiftKey: true, isComposing: true }), true, 'IME can finish composing');
  assert.equal(terminal.keys({ ...enter, shiftKey: true }), false, 'Shift+Enter bypasses xterm plain Enter encoding');
  await flushLayout();
  assert.equal(writes.pop(), '\x1b[13;28;13;1;16;1_', 'ConPTY receives an Enter event with the Shift modifier');
  assert.equal(terminal.keys({ type: 'keydown', ctrlKey: true, key: 'c' }), true, 'Ctrl+C without a selection reaches the PTY');
  assert.equal(terminal.keys({ type: 'keydown', key: 'ArrowUp' }), true, 'arrow keys reach the terminal application');
  terminal.hasSelection = () => true;
  let copied = '';
  terminal.getSelection = () => 'selected text';
  terminal.clearSelection = () => { terminal.selectionCleared = true; };
  let row = 1;
  terminal.getSelectionPosition = () => ({ start: { x: 0, y: row }, end: { x: 13, y: row } });
  const copySelection = () => terminal.keys({ type: 'keydown', ctrlKey: true, key: 'c', preventDefault() {} });
  context.navigator.clipboard = { writeText: async () => { throw new Error('clipboard unavailable'); } };
  assert.equal(copySelection(), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!terminal.selectionCleared, 'failed copy preserves the selection');
  context.navigator.clipboard.writeText = async value => { copied = value; };
  copySelection();
  row++;
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!terminal.selectionCleared, 'a new selection with the same text is preserved');
  assert.equal(copySelection(), false, 'Ctrl+C copies an active selection');
  assert.equal(copied, 'selected text');
  assert.ok(!terminal.selectionCleared, 'copy waits for clipboard confirmation');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(terminal.selectionCleared, true);
  let links;
  terminal.links.provideLinks(1, value => { links = value; });
  assert.equal(links.length, 0);
  terminal.links.provideLinks(2, value => { links = value; });
  assert.deepEqual(Array.from(links, link => link.text), ['src/main.ts:20:3'], 'the Codex alternate screen only exposes source links');
  const before = sizes.length;
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(sizes.length, before, 'output never triggers artificial PTY resizes');
  assert.equal(sizes.length, 0, 'startup dimensions need no redundant resize');
  const fixedSizeBuffer = secondTerminal.buffer.active;
  const fixedSizeHistory = Array.from({ length: fixedSizeBuffer.length }, (_, index) => 'History block ' + index + ' with unique text');
  secondTerminal.lines = fixedSizeHistory;
  fixedSizeBuffer.viewportY = 30;
  secondTerminal.csiHandlers.get('h')([2026]);
  secondTerminal.csiHandlers.get('J')([3]);
  fixedSizeBuffer.viewportY = 0;
  secondTerminal.lines = ['New header', ...fixedSizeHistory];
  fixedSizeBuffer.length++;
  secondTerminal.csiHandlers.get('l')([2026]);
  assert.equal(fixedSizeBuffer.getLine(fixedSizeBuffer.viewportY).translateToString(), fixedSizeHistory[30],
    'a streaming replay preserves the visible history with auto resize disabled');
  const { Terminal } = require('@xterm/xterm');
  const replayTerminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const writeReplay = data => new Promise(resolve => replayTerminal.write(data, resolve));
  const replayHistory = fixedSizeHistory.join('\r\n') + '\r\n';
  const beginReplay = '\x1b[?2026h\x1b[H\x1b[3J\x1b[2J\x1b[H';
  const mockScrollLines = secondTerminal.scrollLines;
  try {
    secondTerminal.buffer = replayTerminal.buffer;
    secondTerminal.scrollToLine = line => replayTerminal.scrollToLine(line);
    secondTerminal.scrollLines = lines => replayTerminal.scrollLines(lines);
    replayTerminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, secondTerminal.csiHandlers.get('h'));
    replayTerminal.parser.registerCsiHandler({ final: 'J' }, secondTerminal.csiHandlers.get('J'));
    replayTerminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, secondTerminal.csiHandlers.get('l'));
    replayTerminal.onData(secondTerminal.data);
    await writeReplay(replayHistory);
    const replayBuffer = replayTerminal.buffer.active;
    replayTerminal.scrollToLine(30);
    const beforeReply = writes.length;
    await writeReplay(beginReplay);
    await writeReplay('\x1b[6n');
    assert.equal(writes[beforeReply], '\x1b[1;1R');
    await writeReplay(replayHistory + '\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, 30, 'a terminal status reply preserves pending viewport recovery');

    await writeReplay(beginReplay + replayHistory);
    secondTerminal.keyInput();
    replayTerminal.input('x', true);
    assert.equal(replayBuffer.viewportY, replayBuffer.baseY, 'typing moves xterm to the bottom');
    await writeReplay('\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, replayBuffer.baseY, 'replay completion respects the position after typing');

    replayTerminal.scrollToLine(30);
    await writeReplay(beginReplay);
    assert.equal(replayBuffer.baseY, 0, 'scrollback is empty when the key arrives');
    secondTerminal.keyInput();
    replayTerminal.input('x', true);
    await writeReplay(replayHistory + '\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, replayBuffer.baseY, 'typing immediately after erase follows the bottom');

    replayTerminal.scrollToLine(30);
    await writeReplay(beginReplay);
    inputHandlers.paste.at(-1)();
    replayTerminal.input('pasted text', true);
    await writeReplay(replayHistory + '\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, replayBuffer.baseY, 'pasting immediately after erase follows the bottom');

    replayTerminal.scrollToLine(30);
    await writeReplay(beginReplay);
    secondTerminal.keyInput();
    replayTerminal.input('x', true);
    await writeReplay(replayHistory);
    wheelHandlers.at(-1)({ deltaY: 3, deltaMode: 1, preventDefault() {}, stopPropagation() {} });
    assert.equal(replayBuffer.viewportY, 3, 'the wheel scrolls before replay completion');
    await writeReplay('\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, 3, 'manual scrolling after typing takes precedence at replay completion');

    secondTerminal.textarea = { value: 'existing' };
    const beginComposition = inputHandlers.compositionstart.at(-1);
    const endComposition = inputHandlers.compositionend.at(-1);
    const waitForComposition = () => new Promise(resolve => setTimeout(resolve, 0));
    replayTerminal.scrollToLine(30);
    await writeReplay(beginReplay + replayHistory);
    beginComposition();
    endComposition({ data: '' });
    await waitForComposition();
    await writeReplay('\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, 30, 'cancelled composition preserves pending viewport recovery');

    await writeReplay(beginReplay);
    beginComposition();
    endComposition({ data: '' });
    secondTerminal.textarea.value += '中文';
    await waitForComposition();
    replayTerminal.input('中文', true);
    await writeReplay(replayHistory + '\x1b[?2026l');
    assert.equal(replayBuffer.viewportY, replayBuffer.baseY, 'composition committed immediately after erase follows the bottom');
  } finally {
    secondTerminal.buffer = { active: fixedSizeBuffer };
    secondTerminal.scrollLines = mockScrollLines;
    replayTerminal.dispose();
  }
  cleanupSecond();
  assert.equal(themeObservers.size, 1);
  for (let width = 700; width <= 900; width += 20) {
    element.clientWidth = width;
    element.clientHeight = width - 100;
    observers[0]();
  }
  assert.equal(sizes.length, 0, 'size changes within a frame are coalesced');
  await flushLayout();
  assert.equal(sizes.length, 1, 'splitter changes resize the Codex PTY once per frame');
  assert.deepEqual({ ...terminal.windowsPtyDuringResize }, { backend: 'conpty' }, 'the alternate screen keeps scrollback reflow enabled');
  assert.equal(terminal.rows, 40, 'growing the panel expands the terminal grid');
  assert.equal(sizes[0].rows, 40, 'PTY receives the expanded row count');
  assert.equal(sizes[0].cols, 90);
  assert.equal(sizes[0].pixelHeight, 800);
  observers[0]();
  await flushLayout();
  assert.equal(sizes.length, 1, 'unchanged container observations do not resize the PTY');
  element.clientHeight = 300;
  observers[0]();
  await flushLayout();
  assert.equal(terminal.rows, 15, 'shrinking the panel also updates the terminal grid');
  assert.equal(sizes.length, 2);
  assert.equal(sizes[1].rows, 15);
  element.clientHeight = 309;
  observers[0]();
  await flushLayout();
  assert.equal(sizes.length, 2, 'pixel changes within the same row do not redraw the console');

  windowHandlers.get('terminal-panel-drag').forEach(handler => handler({ detail: true }));
  for (const height of [400, 500, 200, 600]) {
    element.clientHeight = height;
    observers[0]();
    await flushLayout();
    assert.equal(terminal.rows, 15, 'dragging preserves the grid until release');
    assert.equal(sizes.length, 2, 'dragging does not request intermediate ConPTY redraws');
  }
  windowHandlers.get('terminal-panel-drag').forEach(handler => handler({ detail: false }));
  await flushLayout();
  assert.equal(sizes.length, 3, 'release applies the final size once');
  assert.equal(terminal.rows, 30);
  assert.equal(sizes[2].rows, 30);

  holdResize = true;
  terminal.buffer.active.type = 'normal';
  element.clientHeight = 400;
  observers[0]();
  await flushLayout();
  assert.equal(sizes.length, 4);
  assert.deepEqual(screenClears, [], 'a resize preserves the display and scrollback');
  assert.deepEqual({ ...terminal.windowsPtyDuringResize }, { backend: 'conpty', buildNumber: 21375 }, 'Codex redraws the normal screen without xterm reflow');
  assert.deepEqual({ ...terminal.options.windowsPty }, { backend: 'conpty' }, 'the normal-screen resize restores the reflow option');
  firstChannel.onmessage(Uint8Array.of(0xe4, 0xb8).buffer);
  firstChannel.onmessage(Uint8Array.of(0xad).buffer);
  assert.deepEqual(output.slice(2), [[0xe4, 0xb8], [0xad]], 'a slow resize forwards Rust batches directly in byte order');
  assert.deepEqual(acknowledgements, [1]);
  for (const height of [500, 700, 800]) {
    element.clientHeight = height;
    observers[0]();
    await flushLayout();
    assert.equal(terminal.rows, 20, 'grid waits for an in-flight PTY resize');
  }
  holdResize = false;
  finishResize();
  const beforeAck = acknowledgements.length;
  parsed.splice(0).forEach(callback => callback());
  await flushLayout();
  await flushLayout();
  assert.equal(sizes.length, 5, 'queued layout changes collapse to the latest size');
  assert.equal(sizes[4].rows, 40);
  assert.equal(terminal.rows, 40);
  assert.equal(acknowledgements.length, beforeAck + 1, 'packets parsed together share one cumulative acknowledgement');
  assert.equal(acknowledgements.at(-1), 3, 'the cumulative acknowledgement counts every parsed packet');

  const parseAlertOutput = async (text, row) => {
    sampleText = text;
    sampleRow = row;
    firstChannel.onmessage(Uint8Array.of(65).buffer);
    await new Promise(resolve => setTimeout(resolve, 0));
    parsed.shift()();
    terminal.parsed();
  };
  await parseAlertOutput(undefined, 5);
  await parseAlertOutput('Build done again', 9);
  assert.deepEqual(androidAlerts, ['phone'], 'a resize redraw can move the same match after an empty frame without replaying the alert');
  assert.equal(alertState.previewText, 'Build done again');
  now += 200;
  await parseAlertOutput('Build done again', 10);
  assert.deepEqual(androidAlerts, ['phone', 'phone'], 'a later identical line still triggers a new alert');

  firstChannel.onmessage(Uint8Array.of(66).buffer);
  await new Promise(resolve => setTimeout(resolve, 0));
  const beforeWidthSwitch = sizes.length;
  element.clientWidth = 180;
  observers[0]();
  await flushLayout();
  assert.equal(sizes.length, beforeWidthSwitch, 'a mode switch waits for output already being parsed');
  element.clientWidth = 960;
  observers[0]();
  parsed.shift()();
  await flushLayout();
  await flushLayout();
  assert.deepEqual(sizes.slice(beforeWidthSwitch).map(size => size.cols), [96], 'a superseded mode is never applied after the output barrier');

  const history = '0123456789ABCDEFGHIJ';
  const realTerminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true, windowsPty: terminal.options.windowsPty });
  const writeToRealTerminal = data => new Promise(resolve => realTerminal.write(data, resolve));
  const mockBuffer = terminal.buffer;
  const mockResize = terminal.resize;
  try {
    await writeToRealTerminal(`${history}\r\n${'output\r\n'.repeat(5)}\x1b[?1049h`);
    assert.equal(realTerminal.buffer.active.type, 'alternate');
    terminal.buffer = realTerminal.buffer;
    terminal.resize = (cols, rows) => {
      mockResize.call(terminal, cols, rows);
      realTerminal.options.windowsPty = terminal.options.windowsPty;
      realTerminal.resize(cols, rows);
    };
    element.clientWidth = 100;
    element.clientHeight = 80;
    observers[0]();
    await flushLayout();
    assert.equal(realTerminal.cols, 10);
    await writeToRealTerminal('\x1b[?1049l');
    const buffer = realTerminal.buffer.active;
    assert.equal(buffer.type, 'normal');
    assert.ok(buffer.getLine(1).isWrapped);
    assert.equal(buffer.getLine(0).translateToString(true) + buffer.getLine(1).translateToString(true), history);
  } finally {
    terminal.buffer = mockBuffer;
    terminal.resize = mockResize;
    realTerminal.dispose();
  }

  const buffer = terminal.buffer.active;
  buffer.type = 'normal';
  buffer.viewportY = 40;
  holdResize = true;
  element.clientWidth += 10;
  observers[0]();
  await flushLayout();
  assert.equal(terminal.marker.line, 40, 'resize anchors the first visible history line');
  buffer.viewportY = 0;
  terminal.marker.line = 35;
  await parseAlertOutput(undefined, 0);
  assert.equal(buffer.viewportY, 35, 'an output batch can restore the anchor before the PTY acknowledges');
  holdResize = false;
  finishResize();
  await flushLayout();
  buffer.viewportY = 0;
  terminal.marker.line = 32;
  await parseAlertOutput(undefined, 0);
  assert.equal(buffer.viewportY, 32, 'a late redraw can restore the shifted anchor');
  assert.ok(viewportDiagnostics.some(([message]) => message.includes('viewport changed')));
  terminal.marker.dispose();
  await parseAlertOutput(undefined, 0);
  assert.equal(buffer.viewportY, 0, 'a trimmed anchor leaves the first surviving line visible');
  wheelHandlers[0](wheel);
  buffer.viewportY = 12;
  await parseAlertOutput(undefined, 0);
  assert.equal(buffer.viewportY, 12, 'manual scrolling cancels resize recovery');
  assert.equal(terminal.csiHandlers.get('J')([3]), false, 'diagnostics let xterm erase its own scrollback');
  assert.ok(viewportDiagnostics.some(([message]) => message.includes('CSI 3 J')));

  buffer.viewportY = buffer.baseY;
  element.clientWidth += 10;
  observers[0]();
  await flushLayout();
  buffer.viewportY = 0;
  buffer.baseY += 10;
  await parseAlertOutput(undefined, 0);
  assert.equal(buffer.viewportY, buffer.baseY, 'a late redraw follows the latest output if the session was at the bottom');

  const reflowTerminal = new Terminal({ cols: 20, rows: 5, scrollback: 200, allowProposedApi: true });
  const reflowHistory = Array.from({ length: 100 }, (_, index) => 'History block ' + index + ' with unique text');
  const mockScrollToLine = terminal.scrollToLine;
  const mockRegisterMarker = terminal.registerMarker;
  const reflowMarkers = [];
  const writeReflow = text => new Promise(resolve => reflowTerminal.write(text, resolve));
  try {
    await writeReflow(reflowHistory.join('\r\n') + '\r\n');
    const reflowBuffer = reflowTerminal.buffer.active;
    reflowTerminal.scrollToLine(41);
    assert.ok(reflowBuffer.getLine(41).isWrapped);
    terminal.buffer = reflowTerminal.buffer;
    terminal.resize = (cols, rows) => {
      mockResize.call(terminal, cols, rows);
      reflowTerminal.resize(cols, rows);
    };
    terminal.registerMarker = offset => {
      const marker = reflowTerminal.registerMarker(offset);
      reflowMarkers.push(marker);
      return marker;
    };
    terminal.scrollToLine = line => reflowTerminal.scrollToLine(line);
    element.clientWidth = 400;
    element.clientHeight = 100;
    observers[0]();
    await flushLayout();
    assert.ok(reflowMarkers[0]?.isDisposed, 'widening xterm removes the wrapped continuation marker');
    const topText = () => reflowBuffer.getLine(reflowBuffer.viewportY).translateToString(true);
    assert.equal(topText(), reflowHistory[20], 'reflow keeps the same logical line visible');

    await writeReflow('filler\r\n'.repeat(200 - reflowBuffer.baseY));
    reflowTerminal.scrollToLine(10);
    const firstSurvivingText = reflowBuffer.getLine(11).translateToString(true);
    element.clientWidth = 500;
    observers[0]();
    await flushLayout();
    await writeReflow('new output\r\n'.repeat(11));
    assert.ok(reflowMarkers.at(-1)?.isDisposed, 'scrollback eviction removes the resize marker');
    await parseAlertOutput(undefined, 0);
    assert.equal(reflowBuffer.viewportY, 0);
    assert.equal(topText(), firstSurvivingText, 'scrollback eviction keeps the oldest surviving history visible');
  } finally {
    terminal.buffer = mockBuffer;
    terminal.resize = mockResize;
    terminal.registerMarker = mockRegisterMarker;
    terminal.scrollToLine = mockScrollToLine;
    reflowTerminal.dispose();
  }

  const beforeWindowDrag = sizes.length;
  for (const width of [750, 790, 870, 920]) {
    element.clientWidth = width;
    windowHandlers.get('resize').forEach(handler => handler());
    observers[0]();
    await flushLayout();
    assert.equal(sizes.length, beforeWindowDrag, 'native window dragging does not send intermediate sizes');
  }
  await new Promise(resolve => setTimeout(resolve, 150));
  await flushLayout();
  assert.deepEqual(sizes.slice(beforeWindowDrag).map(size => size.cols), [92], 'native window settles on the final grid');

  const beforeWrites = writes.length;
  terminal.data('a');
  terminal.data('b');
  terminal.data('\x03');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes.slice(beforeWrites), ['ab\x03'], 'input bursts preserve byte order including Ctrl+C');
  holdWrite = true;
  terminal.data('first');
  await new Promise(resolve => setImmediate(resolve));
  terminal.data('second');
  terminal.data('third');
  holdWrite = false;
  finishWrite();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes.slice(beforeWrites + 1), ['first', 'secondthird'], 'pending input is merged behind an in-flight write');
  assert.ok(stops.includes(starts[1]), 'closing the second terminal releases its proxy');
  assert.ok(!stops.includes(starts[0]), 'first proxy stays alive while its terminal runs');
  cleanup();
  assert.equal(themeObservers.size, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(stops.includes(starts[0]), 'unmount releases the first proxy');
});
