import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import test from 'node:test';
import assert from 'node:assert/strict';
test('manual drafts save through Rust and captured drafts only update the UI', async () => {
  const calls = [], events = [];
  const source = fs.readFileSync(new URL('../src/features/codex/utils/codexCommitMessage.ts', import.meta.url), 'utf8');
  const context = vm.createContext({ exports: {}, console,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    window: { dispatchEvent: event => events.push(event) },
    require: () => ({ invoke: async (name, args) => calls.push([name, args]), gitApi: { directory: async () => 'repo/.git/' } }),
  });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, context);
  const helpers = context.exports;
  helpers.rememberCommitDraft('repo', 'manual');
  assert.equal(calls[0][0], 'codex_commit_draft_save');
  helpers.receiveCommitDraft('repo', 'manual\nsubmission');
  assert.equal(helpers.getCommitDraft('repo'), 'manual\nsubmission');
  assert.equal(calls.length, 1);
  assert.equal(events[0].detail.message, 'manual\nsubmission');
  assert.equal(await helpers.codexCommitMessagePath('repo'), 'repo/.git/nexusdesk_commit_msg.txt');
});
