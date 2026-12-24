const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const context = { exports: {}, URL };
const source = fs.readFileSync(`${__dirname}/../src/features/terminal/utils/terminalCwd.ts`, 'utf8');
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, context);

const { terminalCwdFromOsc7 } = context.exports;

test('decodes local Windows paths reported through OSC 7', () => {
  assert.equal(
    terminalCwdFromOsc7('file:///C:/Users/user/My%20Project', true),
    String.raw`C:\Users\user\My Project`,
  );
});

test('decodes Windows UNC paths reported through OSC 7', () => {
  assert.equal(
    terminalCwdFromOsc7('file://server/share/My%20Project', true),
    String.raw`\\server\share\My Project`,
  );
});

test('preserves POSIX paths and rejects unsupported OSC 7 values', () => {
  assert.equal(terminalCwdFromOsc7('file:///home/user/My%20Project', false), '/home/user/My Project');
  assert.equal(terminalCwdFromOsc7('https://example.com/project', false), undefined);
  assert.equal(terminalCwdFromOsc7('file:///home/user/%E0%A4%A', false), undefined);
});
