import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync('src/components/editor/BrowserEditor.tsx', 'utf8');
const start = source.indexOf('    let disposed = false;');
const end = source.indexOf('  }, [tab.id', start);
const compiled = ts.transpileModule(`(() => {${source.slice(start, end)}})()`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test('retrying a failed view closes it before scheduling its replacement', async () => {
  const start = source.indexOf('  const action = async');
  const end = source.indexOf('  const openNavigationUrl', start);
  const code = ts.transpileModule(`${source.slice(start, end)} action("reload");`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const retainedViews = { current: ['older', 'failed'] };
  const retainedIndex = { current: 1 };
  const calls = [];
  await vm.runInNewContext(code, {
    ready: false, error: 'load failure', switching: { current: false },
    labelRef: { current: 'failed' }, retainedViews, retainedIndex,
    setError: () => {},
    invoke: (command, { label, action }) => {
      calls.push([command, label, action]);
      return Promise.resolve();
    },
    setViewGeneration: () => calls.push(['replace']),
  });
  assert.deepEqual(calls, [['browser_action', 'failed', 'close'], ['replace']]);
  assert.deepEqual(retainedViews.current, ['older']);
  assert.equal(retainedIndex.current, 0);
});

test('closing extension management during creation releases the late view', async () => {
  const normalized = source.replace(/\r\n/g, '\n');
  const start = normalized.indexOf('  useEffect(() => {\n    setExtensionsReady(false);');
  const end = normalized.indexOf('  }, [pane, browserRoot, extensionsRequested, extensionsGeneration]);', start);
  const code = ts.transpileModule(normalized.slice(start, end) + '  }, []);', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], readiness = [];
  let cleanup, finish;
  const creation = new Promise(resolve => { finish = resolve; });
  vm.runInNewContext(code, {
    extensionsRequested: true, navigator: { userAgent: 'Windows' },
    extensionLabel: { current: '' },
    reserveBrowser: () => ({ label: 'extensions-view' }),
    setExtensionsReady: ready => readiness.push(ready),
    useEffect: effect => { cleanup = effect(); },
    invoke: (command, { label, action }) => {
      calls.push([command, label, action]);
      return command === 'create_browser' ? creation : Promise.resolve();
    },
  });
  cleanup();
  finish();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [
    ['create_browser', 'extensions-view', undefined],
    ['browser_action', 'extensions-view', 'close'],
  ]);
  assert.deepEqual(readiness, [false]);
});

test('only ready background pages schedule suspension and switching cancels the timer', () => {
  const normalized = source.replace(/\r\n/g, '\n');
  const timerStart = normalized.indexOf('  useEffect(() => {\n    if (!ready');
  const timerEnd = normalized.indexOf('  }, [ready, active, isHome, viewGeneration]);', timerStart);
  const code = ts.transpileModule(normalized.slice(timerStart, timerEnd) + '  }, []);', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [ready, active, isHome, expected] of [
    [false, false, false, false], [true, true, false, false],
    [true, false, false, true], [true, true, true, true],
  ]) {
    let callback, cleanup, delay;
    const calls = [];
    const timers = new Map();
    vm.runInNewContext(code, {
      ready, active, isHome, labelRef: { current: 'page' }, console,
      useEffect: effect => { cleanup = effect(); },
      invoke: (command, args) => { calls.push({ command, ...args }); return Promise.resolve(); },
      window: {
        setTimeout: (fn, ms) => { callback = fn; delay = ms; timers.set(1, fn); return 1; },
        clearTimeout: id => timers.delete(id),
      },
    });
    assert.equal(Boolean(callback), expected);
    if (expected) {
      assert.equal(delay, 45_000);
      callback();
      assert.equal(calls[0].action, 'suspend');
      assert.equal(calls[0].label, 'page');
      cleanup();
      assert.equal(timers.size, 0);
    }
  }
});

for (const loaded of [false, true]) {
  test(`closing a tab during ${loaded ? 'history synchronization' : 'creation'} cannot install late observers`, async () => {
    let finish;
    const paused = new Promise(resolve => { finish = resolve; });
    const calls = [], ready = [], errors = [];
    const retainedViews = { current: [] };
    const context = {
      setReady: value => ready.push(value), pendingView: {}, retainedViews,
      retainedIndex: {}, labelRef: {}, activeRef: { current: true },
      initialUrl: 'https://example.com', setNativeHistory: () => {}, refreshNativeHistory: { current: () => {} },
      performance: { now: () => 0 }, browserDiagnosticUrl: value => value,
      tab: { id: 'tab', browser: { root: 'project', url: 'https://example.com' } },
      reserveBrowser: () => ({ label: 'main-browser-test', warm: loaded, loaded }),
      getCurrentWindow: () => ({ listen: async () => () => {}, onFocusChanged: async () => () => {} }),
      host: { current: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 800, height: 600 }) } },
      browserVisibility: () => ({ visible: true }),
      invoke: (command, args) => {
        calls.push({ command, ...args });
        return command === 'create_browser' || args.action === 'sync' ? paused : Promise.resolve();
      },
      switching: {}, setError: value => errors.push(value),
      ResizeObserver: class { constructor() { assert.fail('observer installed after disposal'); } },
    };
    const cleanup = vm.runInNewContext(compiled, context);
    await new Promise(setImmediate);
    assert.equal(calls.length, 1);
    retainedViews.current = []; // 组件卸载时先关闭其保留的原生视图。
    cleanup();
    finish();
    await new Promise(setImmediate);
    assert.equal(ready.includes(true), false);
    assert.equal(calls.some(call => call.command === 'browser_layout'), false);
    assert.deepEqual(errors, []);
  });
}
