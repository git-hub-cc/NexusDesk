import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/utils/codexCommitMessage.ts', import.meta.url), 'utf8');
function setup(saved = '', beforeWrite = async () => {}, gitDir = 'repo/.git') {
  const writes = [];
  const api = {
    readFile: async () => saved,
    writeFile: async (...args) => { await beforeWrite(...args); writes.push(args); },
  };
  const compiled = ts.transpileModule(source.replace(/^import .*;$/m, '').replace(/export /g, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const helpers = new Function('fsApi', 'gitApi', 'window', 'CustomEvent', compiled + '\nreturn {fillCodexCommitMessage, rememberCommitDraft, codexComposerInput, codexCommitMessagePath, captureCodexSubmission};')(
    api, { directory: async () => gitDir }, { dispatchEvent() {} }, class { constructor(type, options) { Object.assign(this, options); } },
  );
  return { ...helpers, writes };
}

test('Codex fills an empty draft and appends to existing or edited descriptions', async () => {
  const empty = setup('  ');
  await empty.fillCodexCommitMessage('repo', '修复保存问题');
  assert.deepEqual(empty.writes, [['repo/.git/nexusdesk_commit_msg.txt', '修复保存问题']]);
  await empty.fillCodexCommitMessage('repo', 'another prompt');
  assert.deepEqual(empty.writes[1], ['repo/.git/nexusdesk_commit_msg.txt', '修复保存问题\nanother prompt']);
  const existing = setup('existing');
  await existing.fillCodexCommitMessage('repo', 'new');
  assert.deepEqual(existing.writes, [['repo/.git/nexusdesk_commit_msg.txt', 'existing\nnew']]);
  const edited = setup();
  const pending = edited.fillCodexCommitMessage('repo', 'new');
  edited.rememberCommitDraft('repo', 'manual edit');
  await pending;
  assert.deepEqual(edited.writes, [['repo/.git/nexusdesk_commit_msg.txt', 'manual edit\nnew']]);
});

test('placeholder hints cannot enter drafts through capture or direct writes', async () => {
  const state = setup('真实输入');
  for (const text of ['Ask Codex to do anything', '  Ask Codex to do anything…  ']) {
    assert.equal(state.codexComposerInput({ baseY: 0, cursorY: 0, getLine: row => row === 0 ? { isWrapped: false, translateToString: () => `› ${text}` } : undefined }), undefined);
    await state.fillCodexCommitMessage('repo', text);
  }
  assert.deepEqual(state.writes, []);
});

test('submission freezes the project and content and rejects pending terminal output', () => {
  const { captureCodexSubmission } = setup();
  let text = '› 修复中文输入';
  const buffer = { baseY: 0, cursorY: 0, getLine: row => row === 0 ? { isWrapped: false, translateToString: () => text } : undefined };
  assert.equal(captureCodexSubmission(buffer, 'repo', false), undefined);
  const submission = captureCodexSubmission(buffer, 'repo', true);
  text = '› Ask Codex to do anything';
  assert.deepEqual(submission, { root: 'repo', message: '修复中文输入' });
  assert.equal(captureCodexSubmission(buffer, 'other-repo', true), undefined);
});

test('capture includes wrapped content after a cursor moved into the middle', () => {
  const { codexComposerInput } = setup();
  const lines = ['› 第一段', '中文粘贴内容', '最后一段'];
  const buffer = { baseY: 0, cursorY: 1, getLine: row => row < lines.length ? { isWrapped: row > 0, translateToString: () => lines[row] } : undefined };
  assert.equal(codexComposerInput(buffer), '第一段中文粘贴内容最后一段');
});

test('Codex stores drafts in the resolved git directory for linked worktrees', async () => {
  const state = setup('', async () => {}, 'repo/.git/worktrees/feature');
  assert.equal(await state.codexCommitMessagePath('repo'), 'repo/.git/worktrees/feature/nexusdesk_commit_msg.txt');
  await state.fillCodexCommitMessage('repo', 'worktree change');
  assert.equal(state.writes[0][0], 'repo/.git/worktrees/feature/nexusdesk_commit_msg.txt');
});

test('serializes concurrent Codex drafts so an older write cannot erase a newer prompt', async () => {
  let releaseFirst;
  let firstWriteStarted;
  const firstWrite = new Promise(resolve => { releaseFirst = resolve; });
  const started = new Promise(resolve => { firstWriteStarted = resolve; });
  let calls = 0;
  const state = setup('', async () => {
    calls++;
    if (calls === 1) { firstWriteStarted(); await firstWrite; }
  });
  const first = state.fillCodexCommitMessage('repo', 'first');
  await started;
  const second = state.fillCodexCommitMessage('repo', 'second');
  assert.equal(calls, 1);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(state.writes, [
    ['repo/.git/nexusdesk_commit_msg.txt', 'first'],
    ['repo/.git/nexusdesk_commit_msg.txt', 'first\nsecond'],
  ]);
});

test('reads wrapped Codex composer content without capturing shell input', () => {
  const { codexComposerInput } = setup();
  const buffer = lines => ({ baseY: 0, cursorY: lines.length - 1, getLine: row => lines[row] });
  const line = (text, isWrapped = false) => ({ isWrapped, translateToString: () => text });
  assert.equal(codexComposerInput(buffer([line('› 修复'), line('保存问题', true)])), '修复保存问题');
  assert.equal(codexComposerInput(buffer([line('PS C:\\repo> npm run build')])), undefined);
});
