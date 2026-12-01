import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/utils/codexCommitMessage.ts', import.meta.url), 'utf8');
function setup(saved = '', beforeWrite = async () => {}, gitDir = 'repo/.git') {
  const writes = [];
  const events = [];
  const api = {
    readFile: async () => saved,
    writeFile: async (...args) => { await beforeWrite(...args); writes.push(args); },
  };
  const compiled = ts.transpileModule(source.replace(/^import .*;$/gm, '').replace(/export /g, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const helpers = new Function('fsApi', 'gitApi', 'window', 'CustomEvent', 'samePath', compiled + '\nreturn {fillCodexCommitMessage, rememberCommitDraft, codexCommitMessagePath};')(
    api, { directory: async root => typeof gitDir === 'function' ? gitDir(root) : gitDir }, { dispatchEvent(event) { events.push(event.detail); } }, class { constructor(type, options) { Object.assign(this, options); } },
    (left, right) => left === right,
  );
  return { ...helpers, writes, events };
}

test('subdirectory submissions share workspace edits, events and write serialization', async () => {
  const state = setup('old');
  state.rememberCommitDraft('repo', 'manual edit');
  await Promise.all([
    state.fillCodexCommitMessage('repo/src', 'first', 'repo'),
    state.fillCodexCommitMessage('repo', 'second', 'repo'),
  ]);
  const first = state.writes[0][1];
  assert.ok(first.startsWith('manual edit\n'));
  const final = state.writes.at(-1)[1];
  assert.ok(final.includes('first'));
  assert.ok(final.includes('second'));
  assert.ok(state.events.every(event => event.root === 'repo'));
  state.rememberCommitDraft('repo', 'newer manual edit');
  await state.fillCodexCommitMessage('repo/src', 'third', 'repo');
  assert.equal(state.writes.at(-1)[1], 'newer manual edit\nthird');
});

test('nested repositories and linked worktrees do not use the parent workspace draft', async () => {
  for (const gitDir of ['repo/nested/.git', 'repo/.git/worktrees/feature']) {
    const state = setup('', async () => {}, root => root === 'repo' ? 'repo/.git' : gitDir);
    state.rememberCommitDraft('repo', 'parent draft');
    await state.fillCodexCommitMessage('repo/nested', 'child prompt', 'repo');
    assert.equal(state.writes[0][1], 'child prompt');
    assert.equal(state.events[0].root, 'repo/nested');
  }
});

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

test('structured user text matching the old placeholder is preserved', async () => {
  const state = setup();
  await state.fillCodexCommitMessage('repo', 'Ask Codex to do anything');
  assert.equal(state.writes[0][1], 'Ask Codex to do anything');
});
