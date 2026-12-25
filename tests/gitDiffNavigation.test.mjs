import { assetsUrl } from "./helpers/loadSource.mjs";
const { canCompareAsText } = await import(assetsUrl);
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/components/editor/git/GitComparison.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('GitComparison.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let boundary;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'boundary') boundary = node.initializer.getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(boundary);
const compiled = ts.transpileModule(`return ${boundary};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const patch = '@@ -1 +1 @@\n-old\n+new\n';

async function navigate({ direction = 1, staged = false, revision, current = 'a.md', failSave = false, inactive = false, invalidateDuringSearch = false, skippedPaths = [] } = {}) {
  const calls = [], opened = [], notices = [];
  const unavailableDirections = new Set();
  const navigationGeneration = { current: 0 };
  const tab = { id: 'current', diffContext: { root: '/repo', path: current }, diffStaged: staged, revision };
  const files = ['a.md', 'b.md', 'c.md', 'd.md'].map(path => ({ path, worktreePath: `/repo/${path}`, status: '修改', unstaged: path !== 'c.md', staged: path !== 'b.md' }));
  const api = {
    async status() { calls.push('status'); return files; },
    async revisionChanges(root, commit) { calls.push(['revisionChanges', root, commit]); return files; },
    async diff(root, path, staged) { calls.push(['diff', path, staged]); return path === 'b.md' || skippedPaths.includes(path) ? '' : patch; },
    async revisionDiff(root, commit, path) { calls.push(['revisionDiff', commit, path]); return patch; },
  };
  api.findTextDiff = async (root, paths, staged, revision) => {
    for (const path of paths) {
      const patch = revision ? await api.revisionDiff(root, revision, path) : await api.diff(root, path, staged);
      if (patch) return [path, patch];
    }
    if (invalidateDuringSearch) navigationGeneration.current++;
    return null;
  };
  const store = { rootPath: '/repo', activeLeftTabId: inactive ? 'other' : 'current', setFocusedPane() {}, openTab(tab) { opened.push(tab); } };
  const factory = new Function('tab', 'navigating', 'setBusy', 'setNotice', 'flushPendingWrites', 'gitApi', 'canCompareAsText', 'useWorkspaceStore', 'pane', 'navigationToken', 'unavailableDirections', 'navigationGeneration', 'setUnavailableDirections', compiled);
  const run = factory(tab, { current: false }, () => {}, value => notices.push(value), async () => {
    calls.push('save'); if (failSave) throw new Error('save failed');
  }, api, canCompareAsText, { getState: () => store }, 'left', 0, unavailableDirections, navigationGeneration, update => {
    for (const direction of update(unavailableDirections)) unavailableDirections.add(direction);
  });
  await run(direction);
  return { calls, opened, notices, unavailableDirections, run };
}

test('next change crosses unopened files, skipping files with no text changes after saving', async () => {
  const { calls, opened } = await navigate();
  assert.equal(calls[0], 'save');
  assert.equal(opened[0].path, '/repo/c.md');
  assert.equal(opened[0].diffEntry.edge, 'first');
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'diff' && call[2] === 'local'));
  assert.deepEqual(opened[0].diffContext, { root: '/repo', path: 'c.md' });
});

test('previous file opens its last change; staged comparisons retain their worktree path', async () => {
  const { calls, opened } = await navigate({ direction: -1, current: 'd.md', staged: true });
  assert.equal(opened[0].path, '/repo/c.md');
  assert.equal(opened[0].diffStaged, true);
  assert.equal(opened[0].diffEntry.edge, 'last');
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'diff' && call[2] === 'staged'));
});

test('historical comparisons stay within the same commit', async () => {
  const { calls, opened } = await navigate({ revision: 'abc123' });
  assert.equal(opened[0].revision, 'abc123');
  assert.equal(opened[0].path, 'b.md');
  assert.ok(!calls.includes('status'));
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'revisionDiff' && call[1] === 'abc123'));
});

test('end of comparison does not wrap and saving errors or changed active tabs prevent navigation', async () => {
  const end = await navigate({ current: 'd.md' });
  assert.equal(end.opened.length, 0);
  assert.equal(end.notices.at(-1), '已是最后一处差异');
  assert.deepEqual([...end.unavailableDirections], [1]);
  const callsAtEnd = end.calls.length;
  await end.run(1);
  assert.equal(end.calls.length, callsAtEnd);
  await end.run(-1);
  assert.equal(end.opened[0].path, '/repo/c.md');
  for (const options of [{ failSave: true }, { inactive: true }]) {
    const result = await navigate(options);
    assert.equal(result.opened.length, 0);
    assert.equal(result.unavailableDirections.size, 0);
  }
});

test('repository changes during a search discard an outdated end of comparison', async () => {
  const options = { current: 'a.md' };
  const end = await navigate({ ...options, direction: -1 });
  assert.deepEqual([...end.unavailableDirections], [-1]);
  const result = await navigate({ current: 'c.md', direction: -1, skippedPaths: ['a.md'], invalidateDuringSearch: true });
  assert.equal(result.opened.length, 0);
  assert.equal(result.unavailableDirections.size, 0);
  assert.equal(result.notices.at(-1), '');
});
