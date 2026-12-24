import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import test from 'node:test';
import assert from 'node:assert/strict';
const source = fs.readFileSync(new URL('../src/features/codex/utils/codexProxy.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(snapshot, desktop = true) {
  let handler, stops = 0;
  const calls = [];
  const context = vm.createContext({ exports: {}, console, require: () => ({
    invoke: async (name, args) => { calls.push([name, args]); return snapshot; },
    isTauri: () => desktop,
    listen: async (_name, callback) => { handler = callback; return () => { stops++; }; },
  }) });
  vm.runInContext(js, context);
  return { ...context.exports, calls, emit: batch => handler({ payload: batch }), stops: () => stops };
}
test('one snapshot then pushed deltas retain request bodies and stable IDs', async () => {
  const monitor = setup({ cursor: 1, requests: [{ id: 7, requestMessage: 'image', responseBytes: 10, inFlight: true }] });
  const items = [];
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  monitor.emit({ cursor: 2, requests: [{ id: 7, responseBytes: 20, inFlight: false }] });
  assert.equal(monitor.calls.length, 1);
  assert.equal(monitor.calls[0][0], 'codex_proxy_requests');
  assert.equal(items[1].requestMessage, 'image');
  assert.equal(items[0].id, items[1].id);
  assert.equal(items[1].responseBytes, 20);
  assert.equal(items[1].captureMode, 'proxy');
  stop(); await tick();
  assert.equal(monitor.stops(), 1);
  monitor.emit({ cursor: 3, requests: [{ id: 8 }] });
  assert.equal(items.length, 2);
});
test('queues events until snapshot resolves and ignores stale events', async () => {
  let finish;
  const monitor = setup(new Promise(resolve => { finish = resolve; }));
  const items = [];
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  monitor.emit({ cursor: 2, requests: [{ id: 7, responseBytes: 20 }] });
  finish({ cursor: 1, requests: [{ id: 7, requestMessage: 'body' }] });
  await tick();
  assert.equal(items[1].requestMessage, 'body');
  monitor.emit({ cursor: 1, requests: [{ id: 7, requestMessage: 'stale' }] });
  assert.equal(items.length, 2);
  stop();
});
test('cleanup suppresses a late initial snapshot', async () => {
  let finish;
  const monitor = setup(new Promise(resolve => { finish = resolve; }));
  const items = [];
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick(); stop();
  finish({ cursor: 1, requests: [{ id: 7 }] });
  await tick();
  assert.equal(items.length, 0);
});
test('browser preview does not subscribe', () => {
  const monitor = setup(null, false);
  monitor.watchCodexProxy(() => assert.fail())();
  assert.equal(monitor.calls.length, 0);
});

test('archived updates release cached bodies while keeping the same panel entry', async () => {
  const monitor = setup({
    cursor: 1, requests: [{ id: 7, requestMessage: 'request', responseMessage: 'response' }],
  });
  const items = [];
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  monitor.emit({ cursor: 2, requests: [{ id: 7, archived: true, responseBytes: 8 }] });
  assert.equal(items[1].id, items[0].id);
  assert.equal(items[1].requestMessage, '');
  assert.equal(items[1].responseMessage, '');
  assert.equal(items[1].responseBytes, 8);
  stop();
});
