import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/components/git/GitPanel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('GitPanel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const snippets = {};
function visit(node) {
  if (ts.isFunctionDeclaration(node) && ['run', 'initializeRepository'].includes(node.name?.text)) {
    snippets[node.name.text] = node.getText(ast);
  }
  if (ts.isVariableDeclaration(node) && ['refresh', 'refreshHistory'].includes(node.name.getText(ast))) {
    snippets[node.name.text] = `const ${node.name.text} = ${node.initializer.arguments[0].getText(ast)};`;
  }
  ts.forEachChild(node, visit);
}
visit(ast);
const compiled = ts.transpileModule(Object.values(snippets).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function fixture({ exists = false, failInit = false, status } = {}) {
  const state = {};
  const calls = [];
  const api = {
    async isRepository() { calls.push('check'); return exists; },
    async initRepository() {
      calls.push('init');
      if (failInit) throw new Error('permission denied');
      exists = true;
    },
    async log() { calls.push('log'); return []; },
    async settings() { calls.push('settings'); return { remote: '' }; },
  };
  const values = {
    gitApi: api, root: '/notes', limit: 100, mounted: { current: true },
    historyLimit: { current: 100 }, historyRequest: { current: 0 }, statusRequest: { current: 0 },
    locked: { current: false }, pendingRef: { current: new Set() },
    refreshStatus: async () => { calls.push('status'); await status; state.files = ['note.md']; },
    flushPendingWrites: async () => {},
  };
  for (const name of ['HistoryLoading', 'HistoryError', 'IsRepository', 'Files', 'Log', 'HistoryScrolled', 'HasRemote', 'BehindCount', 'Error', 'Busy', 'Notice', 'Operation', 'Stage']) {
    values[`set${name}`] = value => { state[name[0].toLowerCase() + name.slice(1)] = value; };
  }
  const actions = new Function(...Object.keys(values), `${compiled}\nreturn { refresh, refreshHistory, initializeRepository };`)(...Object.values(values));
  return { state, api, calls, ...actions };
}

test('history renders while status is still pending', async () => {
  let finish;
  const status = new Promise(resolve => { finish = resolve; });
  const f = fixture({ exists: true, status });
  f.api.log = async () => ['commit'];
  const refresh = f.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state.log, ['commit']);
  assert.equal(f.state.files, undefined);
  finish();
  await refresh;
});

test('a stale history response cannot overwrite newer results', async () => {
  const f = fixture({ exists: true });
  let finish;
  f.api.log = () => new Promise(resolve => { finish = resolve; });
  const old = f.refreshHistory();
  f.api.log = async () => ['latest'];
  await f.refreshHistory();
  finish(['old']);
  await old;
  assert.deepEqual(f.state.log, ['latest']);
  assert.equal(f.state.historyLoading, false);
});

test('uninitialized workspace shows initialization without loading repository data', async () => {
  const f = fixture();
  f.state.historyScrolled = true;
  await f.refresh();
  assert.equal(f.state.historyScrolled, false);
  assert.deepEqual(f.calls, ['check']);
  assert.equal(f.state.isRepository, false);
  assert.equal(f.state.error, '');
  assert.deepEqual(f.state.files, []);
});

test('initialization refreshes files, history and settings and reports success', async () => {
  const f = fixture();
  await f.initializeRepository();
  assert.deepEqual(f.calls, ['init', 'check', 'status', 'log', 'settings']);
  assert.equal(f.state.isRepository, true);
  assert.deepEqual(f.state.files, ['note.md']);
  assert.equal(f.state.notice, 'Git 仓库初始化成功');
  assert.equal(f.state.busy, false);
  assert.equal(f.state.operation, '正在初始化仓库');
  assert.equal(f.state.stage, '正在刷新 Git 状态');
});

test('failed initialization retains initialization state and allows retry', async () => {
  const f = fixture({ failInit: true });
  await f.refresh();
  await f.initializeRepository();
  assert.equal(f.state.isRepository, false);
  assert.match(f.state.error, /permission denied/);
  assert.equal(f.state.busy, false);
  assert.deepEqual(f.calls, ['check', 'init']);
});

test('existing repository loads data without initializing it', async () => {
  const f = fixture({ exists: true });
  await f.refresh();
  assert.deepEqual(f.calls, ['check', 'status', 'log', 'settings']);
  assert.equal(f.state.isRepository, true);
  assert.equal(f.state.behindCount, 0);
});
