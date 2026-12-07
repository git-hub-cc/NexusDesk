import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/utils/applicationRestart.ts', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/export /g, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function setup(ready = true) {
  const listeners = new Map();
  const calls = [];
  let timeout;
  const context = vm.createContext({
    console, crypto: { randomUUID: () => 'request' },
    document: { getElementById: () => ({ setAttribute() {}, removeAttribute() {} }) },
    window: { setTimeout: callback => { timeout = callback; return 1; }, clearTimeout() {} },
    getCurrentWindow: () => ({ label: 'main' }),
    getAllWindows: async () => ['main', 'window-other', 'main-browser-old-popup-1'].map(label => ({ label })),
    invoke: async command => { calls.push(command); },
    listen: async (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event); },
    emitTo: async (label, event, payload) => {
      calls.push([label, event]);
      if (event === 'application-restart-prepare') {
        if (ready === 'timeout') timeout();
        else listeners.get('application-restart-response')({ payload: { id: payload.id, label, ready } });
      }
    },
  });
  vm.runInContext(compiled, context);
  vm.runInContext('setRestartPreparation(async () => true)', context);
  return { context, calls };
}

test('restart waits for workspace approval and excludes browser popups', async () => {
  const { context, calls } = setup();
  await vm.runInContext('requestApplicationRestart()', context);
  assert.ok(calls.includes('browser_restart_application'));
  assert.deepEqual(calls.filter(Array.isArray).filter(call => call[1] === 'application-restart-prepare'),
    [['window-other', 'application-restart-prepare']]);
});

for (const ready of [false, 'timeout']) {
  test(`restart is cancelled on ${ready === false ? 'save rejection' : 'timeout'}`, async () => {
    const { context, calls } = setup(ready);
    await assert.rejects(vm.runInContext('requestApplicationRestart()', context), /重启已取消/);
    assert.ok(!calls.includes('browser_restart_application'));
    assert.ok(calls.some(call => Array.isArray(call) && call[1] === 'application-restart-cancel'));
  });
}
