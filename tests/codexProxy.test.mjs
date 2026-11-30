import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../src/utils/codexProxy.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
function setup(invoke, desktop = true) {
  const timers = new Map();
  let id = 0;
  const context = vm.createContext({ exports: {}, require: () => ({ invoke, isTauri: () => desktop }),
    setTimeout: fn => { timers.set(++id, fn); return id; }, clearTimeout: key => timers.delete(key) });
  vm.runInContext(js, context);
  return { ...context.exports, timers };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('Codex launches prepare capture while preserving the executable and existing arguments', async () => {
  const { prepareCodexLaunch } = setup(async name => {
    assert.equal(name, 'codex_proxy_start');
    return { providerId: 'custom_proxy', proxyBaseUrl: 'http://127.0.0.1:1234' };
  });
  const command = await prepareCodexLaunch("codex --no-alt-screen '审核当前变更'");
  assert.ok(command.includes('model_providers.custom_proxy.base_url="http://127.0.0.1:1234"'));
  assert.ok(command.includes('model_providers.custom_proxy.supports_websockets=false'));
  assert.ok(command.startsWith('codex '));
  assert.ok(command.endsWith(" --no-alt-screen '审核当前变更'"));
  assert.ok(!command.includes('model_provider='), 'preserves provider credentials and other settings');
  const openai = setup(async () => ({ providerId: 'openai', proxyBaseUrl: 'http://127.0.0.1:1234' }));
  assert.equal(await openai.prepareCodexLaunch('codex resume'), 'codex -c \'openai_base_url="http://127.0.0.1:1234"\' resume');
});

test('proxy polling preserves metrics and updates a stable ID as a stream completes', async () => {
  const calls = [], items = [];
  const monitor = setup(async (command, args) => {
    if (command === 'codex_diagnostic_event') return;
    calls.push([command, args.cursor]);
    return { cursor: calls.length, requests: [{ id: 7, status: 200,
      requestBytes: 123, responseBytes: calls.length * 10, timeMs: 50, inFlight: calls.length === 1 }] };
  });
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  assert.deepEqual(calls[0], ['codex_proxy_requests', null]);
  const [key, poll] = [...monitor.timers.entries()][0];
  monitor.timers.delete(key); poll(); await tick();
  assert.deepEqual(calls[1], ['codex_proxy_requests', 1]);
  assert.equal(items[0].id, items[1].id);
  assert.equal(items[0].captureMode, 'proxy');
  assert.equal(items[0].source, 'codex');
  assert.equal(items[0].requestBytes, 123);
  assert.equal(items[1].responseBytes, 20);
  assert.equal(items[1].inFlight, false);
  assert.ok(items[0].id < -1_000_000_000_000, 'does not collide with browser and log record IDs');
  stop(); assert.equal(monitor.timers.size, 0);
});

test('cleanup suppresses late responses', async () => {
  const calls = [];
  let finish;
  const monitor = setup(async (_command, args) => {
    calls.push(args.cursor);
    if (calls.length === 1) return { cursor: 0, requests: [] };
    return new Promise(resolve => { finish = resolve; });
  });
  const items = [];
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  const [key, poll] = [...monitor.timers.entries()][0];
  monitor.timers.delete(key); poll(); await tick();
  assert.deepEqual(calls, [null, 0]);
  stop();
  finish({ cursor: 1, requests: [{ id: 1 }] });
  await tick();
  assert.equal(items.length, 0);
  assert.equal(monitor.timers.size, 0);
});

test('stream updates reuse image requests and accept changed bodies', async () => {
  const image = `data:image/png;base64,${'A'.repeat(1024 * 1024)}`;
  const updates = [image, undefined, `${image}\n[fallback]`, undefined];
  const items = [];
  let index = 0;
  const monitor = setup(async () => {
    const requestMessage = updates[index++];
    return { cursor: index, requests: [{ id: 7, ...(requestMessage === undefined ? {} : { requestMessage }) }] };
  });
  const stop = monitor.watchCodexProxy(item => items.push(item));
  await tick();
  for (let i = 1; i < updates.length; i++) {
    const [key, poll] = [...monitor.timers.entries()][0];
    monitor.timers.delete(key); poll(); await tick();
  }
  assert.equal(items[0].requestMessage, image);
  assert.equal(items[1].requestMessage, image);
  assert.equal(items[2].requestMessage, `${image}\n[fallback]`);
  assert.equal(items[3].requestMessage, items[2].requestMessage);
  stop();
});

test('browser preview and other terminal tools do not start a capture proxy', async () => {
  const monitor = setup(() => assert.fail('desktop invocation'), false);
  monitor.watchCodexProxy(() => assert.fail())();
  assert.equal(await monitor.prepareCodexLaunch('codex'), 'codex');
  assert.equal(await setup(() => assert.fail('proxy invocation')).prepareCodexLaunch('echo codex'), 'echo codex');
});

test('poll failures are recorded once per interval and recovery retains the request cursor', async () => {
  const events = [];
  let polls = 0;
  const monitor = setup(async (command, args) => {
    if (command === 'codex_diagnostic_event') { events.push(args); return; }
    polls++;
    if (polls < 3) throw new Error('IPC unavailable');
    return { cursor: 9, requests: [] };
  });
  const stop = monitor.watchCodexProxy(() => assert.fail());
  await tick();
  for (let index = 0; index < 2; index++) {
    const [key, poll] = [...monitor.timers.entries()][0];
    monitor.timers.delete(key); poll(); await tick();
  }
  assert.deepEqual(events.map(event => event.kind), ['capture.poll_failed', 'capture.poll_recovered']);
  assert.equal(events[1].details.failures, 2);
  assert.equal(events[1].details.cursor, 9);
  stop();
});
