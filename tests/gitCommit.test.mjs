import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/components/git/GitPanel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('GitPanel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let runSource;
let commitSource;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'run') runSource = node.getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'run' &&
      ts.isArrowFunction(node.arguments[0]) && node.arguments[0].getText(ast).includes('gitApi.commit(')) {
    commitSource = node.getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(runSource && commitSource);
const compiled = ts.transpileModule(`${runSource}\nreturn ${commitSource};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

async function submit({ failSave = false, failStage = false, edited = true, externalStage = false } = {}) {
  let disk = 'old';
  let index = 'old';
  let committed;
  let error;
  let busy;
  let operation;
  const stages = [];
  const calls = [];
  const execute = new Function('gitApi', 'flushPendingWrites', 'files', 'root', 'message',
    'locked', 'pendingRef', 'mounted', 'setBusy', 'setError', 'setNotice', 'refresh', 'changeMessage', 'setOperation', 'setStage', 'mergeInProgress', compiled);
  await execute({
    invalidateStatus() { calls.push(['invalidate']); },
    async status() {
      calls.push(['status']);
      return [
        { path: 'notes/a.md', staged: true, unstaged: disk !== index },
        { path: 'other/a.md', staged: externalStage, unstaged: true },
        { path: 'deleted.md', staged: true, unstaged: false },
      ];
    },
    async stageMany(root, paths, staged) {
      calls.push(['stageMany', paths, staged]);
      if (failStage) throw new Error('stage failed');
      index = disk;
    },
    async commit() { calls.push(['commit']); committed = index; return 'abcdef12'; },
  }, async () => {
    calls.push(['save']);
    if (failSave) throw new Error('save failed');
    if (edited) disk = 'latest editor content';
  }, [
    { path: 'notes/a.md', staged: true },
    { path: 'other/a.md', staged: false },
    { path: 'deleted.md', staged: true },
  ], '/repo', 'message', { current: false }, { current: new Set() }, { current: true },
  value => { busy = value; }, value => { error = value; }, () => {}, async () => {}, () => {},
  value => { operation = value; }, value => { stages.push(value); }, false);
  return { calls, committed, error, busy, operation, stages };
}

test('commit includes flushed edits and restages only selected paths before committing', async () => {
  const result = await submit();
  assert.equal(result.committed, 'latest editor content');
  assert.deepEqual(result.calls, [
    ['save'], ['invalidate'], ['status'], ['stageMany', ['notes/a.md'], true], ['commit'],
  ]);
  assert.equal(result.error, '');
  assert.equal(result.operation, '正在提交');
  assert.deepEqual(result.stages, ['正在保存文件', '正在提交', '正在刷新 Git 状态']);
  assert.equal(result.busy, false);
});

test('unchanged staged files need no index write', async () => {
  const result = await submit({ edited: false });
  assert.deepEqual(result.calls, [['save'], ['invalidate'], ['status'], ['commit']]);
});

test('external changes to the staged selection prevent an unintended commit', async () => {
  const result = await submit({ externalStage: true });
  assert.match(result.error, /暂存区已变化/);
  assert.deepEqual(result.calls, [['save'], ['invalidate'], ['status']]);
});

test('save or restage failure prevents commit', async () => {
  for (const options of [{ failSave: true }, { failStage: true }]) {
    const result = await submit(options);
    assert.equal(result.committed, undefined);
    assert.match(result.error, options.failSave ? /save failed/ : /stage failed/);
    assert.deepEqual(result.calls, options.failSave ? [['save']] : [
      ['save'], ['invalidate'], ['status'], ['stageMany', ['notes/a.md'], true],
    ]);
    assert.equal(result.calls.some(call => call[0] === 'commit'), false);
    assert.equal(result.busy, false);
    assert.equal(result.stages.includes('正在刷新 Git 状态'), false);
  }
});
