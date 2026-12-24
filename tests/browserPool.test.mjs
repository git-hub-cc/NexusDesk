import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/features/browser/utils/browserPool.ts', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/export /g, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('browser views are allocated on demand', () => {
  let id = 0;
  const context = vm.createContext({
    crypto: { randomUUID: () => String(++id) },
    getCurrentWindow: () => ({ label: 'main' }),
  });
  vm.runInContext(compiled, context);
  const run = code => vm.runInContext(code, context);

  const first = run('reserveBrowser()');
  const second = run('reserveBrowser()');
  assert.equal(first.warm, false);
  assert.equal(second.warm, false);
  assert.notEqual(first.label, second.label);
});

test('browser session reports unsafe cleanup and warns for hidden pending views', async () => {
  const warnings = [];
  const calls = [];
  let result = { pending: [], blocked: [] };
  const context = vm.createContext({
    crypto: { randomUUID: () => 'session' },
    console: { warn: (...args) => warnings.push(args) },
    invoke: async (command, args) => { calls.push({ command, args }); return result; },
  });
  vm.runInContext(compiled, context);
  assert.equal(await vm.runInContext('initializeBrowserSession()', context), result);
  result = { pending: ['hidden-view'], blocked: [] };
  assert.equal(await vm.runInContext('initializeBrowserSession()', context), result);
  assert.equal(warnings.length, 1);
  result = { pending: [], blocked: ['visible-view'] };
  assert.equal(await vm.runInContext('initializeBrowserSession()', context), result);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.command === 'browser_begin_session' && call.args.session === 'session'));
});
