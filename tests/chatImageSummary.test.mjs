import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/chat/imageSummary.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source.replace(/^import .*;\r?$/gm, ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function setup(respond) {
  const listeners = new Map();
  const calls = [];
  const context = {
    exports: {}, crypto: { randomUUID: () => 'test' },
    listen: async (event, callback) => {
      listeners.set(event, callback);
      return () => listeners.delete(event);
    },
    chatApi: {
      prepare: async id => calls.push(['prepare', id]),
      complete: async (id, messages, overrides) => {
        calls.push(['complete', messages, overrides]);
        await respond(listeners, id);
      },
      cancel: async id => calls.push(['cancel', id]),
    },
  };
  vm.runInNewContext(compiled, context);
  return { summarize: context.exports.summarizeImage, calls, listeners };
}

test('summary collects independent stream chunks and uses the selected API settings', async () => {
  const { summarize, calls, listeners } = setup(async (events, id) => {
    events.get(`chat-stream-${id}`)({ payload: '左侧是' });
    events.get(`chat-stream-${id}`)({ payload: '红色按钮' });
  });
  const image = { name: 'screen.png', url: 'data:image/png;base64,aA==' };
  const overrides = { model: 'vision-model', format: 'responses' };
  assert.equal(await summarize(image, overrides), '左侧是红色按钮');
  assert.equal(calls[1][1][0].imageUrls[0], image.url);
  assert.equal(calls[1][2], overrides);
  assert.equal(listeners.size, 0);
  assert.equal(calls.at(-1)[0], 'cancel');
});

test('empty and failed summaries are rejected and listeners are removed', async () => {
  for (const response of [async () => {}, async (events, id) => {
    events.get(`chat-stream-error-${id}`)({ payload: '接口不可用' });
  }, async () => { throw new Error('network'); }]) {
    const { summarize, listeners, calls } = setup(response);
    await assert.rejects(summarize({ name: 'a.png', url: 'data:image/png;base64,aA==' }, {}));
    assert.equal(listeners.size, 0);
    assert.equal(calls.at(-1)[0], 'cancel');
  }
});
