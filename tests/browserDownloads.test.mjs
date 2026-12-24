import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/editor/browser/BrowserDownloads.tsx', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('export function downloadSize'), source.indexOf('export function BrowserDownloads'));
const compiled = ts.transpileModule(helpers, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { downloadSize, mergeDownload, isFailedExtensionDownload } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

test('only failed extension files offer extension installation recovery', () => {
  assert.equal(isFailedExtensionDownload({ state: 'failed', name: 'extension.CRX', path: '' }), true);
  assert.equal(isFailedExtensionDownload({ state: 'failed', name: 'download', path: 'C:\\Downloads\\extension.crx' }), true);
  assert.equal(isFailedExtensionDownload({ state: 'failed', name: 'file.zip', path: '' }), false);
  assert.equal(isFailedExtensionDownload({ state: 'completed', name: 'extension.crx', path: '' }), false);
});

test('download sizes stay readable for unknown, small and large files', () => {
  assert.equal(downloadSize(0), '0 B');
  assert.equal(downloadSize(512), '512 B');
  assert.equal(downloadSize(1024), '1.0 KB');
  assert.equal(downloadSize(1024 ** 3 * 1.5), '1.5 GB');
});

test('a late snapshot cannot overwrite newer progress or a completed download', () => {
  const active = { id: 'one', revision: 2, state: 'downloading', received: 50 };
  let items = mergeDownload([], active);
  assert.equal(mergeDownload(items, { ...active, revision: 1, received: 0 }), items);
  items = mergeDownload(items, { ...active, revision: 3, state: 'completed', received: 100 });
  assert.equal(mergeDownload(items, active), items);
  items = mergeDownload(items, { id: 'two', revision: 1 });
  assert.equal(items.length, 2);
  assert.equal(items.find(item => item.id === 'one').state, 'completed');
});

test('a one MB download closes after snapshot reconciliation when its completion event is lost', async () => {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, nextTimer = 0, listener, listenCount = 0, reads = 0;
  let snapshot = [{ id: 'fast', label: 'browser', name: 'small.bin', state: 'downloading', received: 0, total: 1048576, revision: 1 }];
  const depsChanged = (before, after) => !before || after.some((value, index) => value !== before[index]);
  globalThis.__downloadHooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = cursor++;
      if (depsChanged(slots[index]?.deps, deps)) effects.push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      });
    },
    invoke: async () => { reads++; return snapshot; },
    getCurrentWindow: () => ({ listen: async (_, callback) => { listenCount++; listener = callback; return () => {}; } }),
    revealItemInDir() {}, Download() {}, FolderOpen() {}, X() {},
    h: (type, props, ...children) => ({ type, props, children }),
    window: {
      setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
      addEventListener() {}, removeEventListener() {},
    },
  };
  const bindings = `const { ${Object.keys(globalThis.__downloadHooks).join(', ')} } = globalThis.__downloadHooks;\n`;
  const componentCode = ts.transpileModule(bindings + source.replace(/^import .*;\r?$/gm, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'h' },
  }).outputText;
  const { BrowserDownloads } = await import(`data:text/javascript;base64,${Buffer.from(componentCode).toString('base64')}#lost-completion`);
  const render = (offset = 0) => {
    cursor = offset;
    const result = BrowserDownloads({ labels: ['browser'] });
    while (effects.length) effects.shift()();
    return result;
  };
  const fireTimers = delay => {
    for (const [id, timer] of [...timers]) {
      if (timer.delay !== delay) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  render(); render(10); await settle();
  assert.ok(render());
  assert.ok(render(10));
  assert.equal(typeof listener, 'function');
  assert.equal(listenCount, 1);
  assert.equal(reads, 1);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [5000]);
  // 不向组件派发 StateChanged 或 browser-download 事件。
  snapshot = [{ ...snapshot[0], state: 'completed', received: 1048576, revision: 2 }];
  fireTimers(5000);
  await settle(); render(); render(10);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [1500, 1500]);
  fireTimers(1500);
  assert.equal(render(), null);
  assert.equal(render(10), null);
  for (const slot of slots) slot?.cleanup?.();
  assert.equal(timers.size, 0);
  delete globalThis.__downloadHooks;
});

test('polling tracks the initial active download and recovers missed events while idle', async () => {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, nextTimer = 0;
  const depsChanged = (before, after) => !before || after.some((value, index) => value !== before[index]);
  let snapshot = [{ id: 'initial', label: 'browser', name: 'file.bin', path: '', received: 0, total: 100, speed: 0, connections: 1, state: 'downloading', message: '正在下载', revision: 1 }];
  globalThis.__downloadHooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = cursor++;
      if (depsChanged(slots[index]?.deps, deps)) effects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
    },
    invoke: async () => snapshot,
    getCurrentWindow: () => ({ listen: async () => { throw new Error('event subscription unavailable'); } }),
    revealItemInDir() {}, Download() {}, FolderOpen() {}, X() {},
    h: (type, props, ...children) => ({ type, props, children }),
    window: {
      setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
      addEventListener() {}, removeEventListener() {},
    },
  };
  const bindings = `const { ${Object.keys(globalThis.__downloadHooks).join(', ')} } = globalThis.__downloadHooks;\n`;
  const componentCode = ts.transpileModule(bindings + source.replace(/^import .*;\r?$/gm, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'h' },
  }).outputText;
  const { BrowserDownloads } = await import(`data:text/javascript;base64,${Buffer.from(componentCode).toString('base64')}#initial-active`);
  const render = () => { cursor = 0; const result = BrowserDownloads({ labels: ['browser'] }); while (effects.length) effects.shift()(); return result; };
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const fireTimer = delay => {
    const [id, timer] = [...timers].find(([, timer]) => timer.delay === delay);
    timers.delete(id);
    timer.callback();
  };
  const checkDelays = () => [...timers.values()].map(timer => timer.delay).filter(delay => delay !== 1500);
  render(); await settle(); render();
  assert.deepEqual(checkDelays(), [500]);
  snapshot = [{ ...snapshot[0], state: 'completed', revision: 2, received: 100 }];
  fireTimer(500);
  await settle(); render();
  assert.deepEqual(checkDelays(), [5000]);
  snapshot = [{ ...snapshot[0], id: 'missed', name: 'missed.zip', state: 'failed', message: '下载已中断', revision: 2 }];
  fireTimer(5000);
  await settle();
  assert.match(JSON.stringify(render()), /下载已中断/);
  assert.deepEqual(checkDelays(), [5000]);
  for (const slot of slots) slot?.cleanup?.();
  assert.equal(timers.size, 0);
  delete globalThis.__downloadHooks;
});
