const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const loadRemote = require('./helpers/loadRemote.cjs');

test('existing file API routes SFTP tree entries, reads, writes and renames to the right server', async () => {
  const calls = [];
  const remote = loadRemote(async (command, args) => {
    calls.push({ command, args });
    if (args.operation === 'list') return [ { name: 'Folder', path: '/home/Folder', directory: true }, { name: 'a #%.txt', path: '/home/a #%.txt', directory: false } ];
    if (args.operation === 'read') return 'remote contents';
    if (args.operation === 'rename') return args.content;
  });
  const context = { exports: {}, require: name => name === '../features/workspace/utils/remote' ? remote
    : name === '../features/files/utils/treeFileCache' ? { invalidateTreeFiles() {}, readCachedTreeFile: read => read() }
      : {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/utils/api.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, context);
  const api = context.exports.fsApi;
  const tree = await api.readDirectory('sftp://server-1/home');
  assert.equal(tree[0].id, 'sftp://server-1/home/Folder');
  assert.deepEqual(Array.from(tree[0].children), []);
  assert.equal(tree[1].id, 'sftp://server-1/home/a #%.txt');
  assert.equal(tree[1].children, undefined, 'Arborist must treat remote files as leaves');
  assert.equal(await api.readFile(tree[1].id), 'remote contents');
  const snapshot = await api.readFileSnapshot(tree[1].id);
  assert.equal(snapshot.content, 'remote contents');
  assert.equal(snapshot.version, undefined);
  await api.writeFile(tree[1].id, 'sftp://literal-content/keep-this');
  assert.equal(calls.at(-1).args.content, 'sftp://literal-content/keep-this');
  assert.equal(calls.at(-1).args.path, '/home/a #%.txt');
  assert.equal(await api.renameEntry(tree[1].id, 'new.txt'), 'sftp://server-1/home/new.txt');
  assert.ok(calls.every(call => call.command === 'remote_files' && call.args.id === 'server-1'));
  await api.copyFileToDir('C:/local.txt', 'sftp://server-1/home');
  assert.equal(calls.at(-1).command, 'remote_files');
  assert.equal(calls.at(-1).args.id, 'server-1');
  assert.equal(calls.at(-1).args.operation, 'upload');
  assert.equal(calls.at(-1).args.path, '/home/local.txt');
  assert.equal(calls.at(-1).args.content, 'C:/local.txt');
  const count = calls.length;
  await assert.rejects(api.moveEntry('sftp://server-1/a', 'sftp://server-2/home'), /跨服务器/);
  await assert.rejects(api.moveEntry('C:/local.txt', 'sftp://server-1/home'), /本地与远程/);
  await assert.rejects(api.writeFileClipboard([tree[1].id], false), /不支持/);
  assert.equal(calls.length, count, 'unsupported remote operations must never hit the local filesystem');
  await api.writeFile('C:/local.txt', 'sftp://this-is-content/not-a-path');
  assert.equal(calls.at(-1).command, 'write_file');
});

test('shared TerminalSession starts separate remote shells, preserves early replies, and only closes its own channel', { timeout: 2000 }, async t => {
  const effects = [], calls = [], terminals = [], starts = [];
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const acknowledged = [Promise.withResolvers(), Promise.withResolvers()];
  const writes = [Promise.withResolvers(), Promise.withResolvers()];
  const element = { clientWidth: 800, clientHeight: 300, addEventListener() {}, removeEventListener() {}, toggleAttribute() {}, querySelector: () => null };
  class MockTerminal {
    constructor(options) {
      this.options = options;
      terminals.push(this); this.cols = 100; this.rows = 30;
      this.buffer = { active: { type: 'normal', baseY: 0, cursorY: 0, cursorX: 0, getLine: () => ({ isWrapped: false, translateToString: () => '' }) } };
      this.parser = { registerCsiHandler: () => ({ dispose() {} }) };
    }
    unicode = {};
    loadAddon() {} open() {} focus() {} dispose() { this.disposed = true; }
    attachCustomKeyEventHandler() {}
    onKey() { return { dispose() {} }; }
    onWriteParsed() { return { dispose() {} }; }
    onScroll() { return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    registerLinkProvider() { return { dispose() {} }; }
    onData(handler) { this.input = handler; return { dispose() {} }; }
    write(_data, callback) { assert.ok(!this.disposed); this.input('\x1b[1;1R'); callback(); }
    writeln() {}
  }
  const mocks = {
    '@/stores/terminalStore': { useTerminalStore: selector => selector({ historyTransparency: 0 }) },
    '@/stores/androidAlertStore': { useAndroidAlertStore: { subscribe: () => () => {}, getState: () => ({}) } },
    '@/stores/workspaceStore': { useWorkspaceStore: { getState: () => ({ rootPath: null }) } },
    '@/features/terminal/utils/terminalHistory': { matchTerminalHistory: () => [], terminalPromptInput: () => undefined },
    react: { useRef: value => ({ current: value === null ? element : value }), useState: value => [value, () => {}], useEffect: fn => effects.push(fn) },
    'react/jsx-runtime': { jsx() {}, jsxs() {} },
    '@tauri-apps/api/core': {
      Channel: class {},
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === 'start_remote_terminal') {
          const index = starts.length;
          const start = Promise.withResolvers();
          starts.push(start);
          args.onEvent.onmessage(Uint8Array.of(27, 91, 54, 110).buffer);
          started[index].resolve(args);
          await start.promise;
        }
        if (command === 'acknowledge_terminal_output') acknowledged[Number(args.id.split('-').at(-1)) - 1].resolve();
        if (command === 'write_remote_terminal') writes[Number(args.terminalId.split('-').at(-1)) - 1].resolve(args);
      },
    },
    '@/features/workspace/utils/remote': loadRemote(),
    '@xterm/xterm': { Terminal: MockTerminal },
    '@xterm/addon-fit': { FitAddon: class { fit() {} } },
    '@xterm/addon-unicode11': { Unicode11Addon: class {} },
  };
  let sequence = 0;
  const context = { exports: {}, require: name => mocks[name] ?? {}, crypto: { randomUUID: () => `shell-${++sequence}` },
    window: { addEventListener() {}, removeEventListener() {}, clearTimeout, setTimeout }, setTimeout, clearTimeout,
    getComputedStyle(host) {
      assert.equal(host, element);
      return { getPropertyValue: name => ({
        '--ide-font-ui-base': '13px',
        '--ide-bg': ' #2b2d30',
        '--ide-text-primary': ' #dfe1e5',
        '--ide-fg': ' #a9b7c6',
        '--ide-terminal-selection-bg': ' #35373b',
        '--ide-terminal-black': ' #1e1f22',
        '--ide-terminal-bright-black': ' #6f737a',
      })[name] ?? '' };
    },
    document: { documentElement: {}, createElement: () => ({ setAttribute() {}, replaceChildren() {}, remove() {}, style: {} }), fonts: { ready: Promise.resolve() } },
    requestAnimationFrame: callback => setImmediate(callback),
    cancelAnimationFrame: clearImmediate,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/components/layout/TerminalSession.tsx', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText, context);
  const mount = id => {
    const before = effects.length;
    context.exports.TerminalSession({ session: { id, remoteId: 'server-1', cwd: 'sftp://server-1/home', name: 'SSH', command: '' }, active: false });
    const cleanups = effects.slice(before).map(effect => effect()).filter(cleanup => typeof cleanup === 'function');
    return () => cleanups.forEach(cleanup => cleanup());
  };
  let cleanup1 = mount('tab-1');
  t.after(() => { cleanup1?.(); for (const start of starts) start.resolve(); });
  const firstStart = await started[0].promise;
  assert.equal(firstStart.id, 'server-1');
  assert.equal(firstStart.cwd, '/home');
  await acknowledged[0].promise;
  assert.equal(calls.filter(call => call.command === 'write_remote_terminal').length, 0);
  starts[0].resolve();
  assert.equal((await writes[0].promise).data, '\x1b[1;1R');
  const cleanup2 = mount('tab-2');
  t.after(cleanup2);
  const secondStart = await started[1].promise;
  await acknowledged[1].promise;
  starts[1].resolve();
  await writes[1].promise;
  for (const terminal of terminals) {
    assert.equal(terminal.options.fontSize, 14);
    const { background, foreground, cursor, selectionBackground, black, brightBlack } = terminal.options.theme;
    assert.deepEqual({ background, foreground, cursor, selectionBackground, black, brightBlack }, {
      background: '#2b2d30', foreground: '#dfe1e5', cursor: '#a9b7c6',
      selectionBackground: '#35373b', black: '#1e1f22', brightBlack: '#6f737a',
    });
  }
  assert.notEqual(firstStart.terminalId, secondStart.terminalId);
  cleanup1();
  cleanup1 = undefined;
  await new Promise(resolve => setImmediate(resolve));
  const close = calls.find(call => call.command === 'close_remote_terminal');
  assert.equal(close.args.terminalId, firstStart.terminalId);
  terminals[1].input('echo still-alive\r');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1).args.terminalId, secondStart.terminalId);
  assert.equal(calls.at(-1).args.data, 'echo still-alive\r');
  assert.ok(!calls.some(call => call.command === 'close_remote' || call.command === 'start_terminal'));
});


test('local transfer APIs preserve conflict options and partial move outcomes', async () => {
  const calls = [];
  const outcome = { target: 'C:/target/source', moved: [
    { source: 'C:/source/a.txt', target: 'C:/target/source/a.txt', subtree: false },
  ], error: '????????', indexPending: true };
  const remote = loadRemote(async (command, args) => {
    calls.push({ command, args });
    return command === 'copy_file_to_dir' ? undefined : outcome;
  });
  const context = { exports: {}, require: name => name === '../features/workspace/utils/remote' ? remote : {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/utils/api.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  const api = context.exports.fsApi;
  const opts = { mergeFolders: true, overwritePaths: ['C:/target/source/a.txt'], skipPaths: ['C:/target/source/b.txt'] };
  assert.equal(await api.moveEntry('C:/source', 'C:/target', opts), outcome);
  assert.equal(calls.at(-1).command, 'move_entry');
  assert.equal(calls.at(-1).args.opts, opts);
  assert.equal(await api.renameEntry('C:/source', 'renamed', opts), outcome);
  assert.equal(calls.at(-1).command, 'rename_entry');
  assert.equal(calls.at(-1).args.name, 'renamed');
  assert.equal(calls.at(-1).args.opts, opts);
  await api.copyFileToDir('C:/source', 'C:/target', opts);
  assert.equal(calls.at(-1).command, 'copy_file_to_dir');
  assert.equal(calls.at(-1).args.opts, opts);
});
