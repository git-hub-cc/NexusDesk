import fs from 'node:fs';
import ts from 'typescript';
import assert from 'node:assert/strict';
import test from 'node:test';

const source = fs.readFileSync(new URL('../src/features/music/utils/musicLyrics.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { parseLyrics, activeLyricIndex } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('parses repeated timestamps, fractional seconds and metadata', () => {
  const lines = parseLyrics('[ar:歌手]\n[01:02.345][00:02.3]重复\n[00:05.30]下一句\n[00:08.000]');
  assert.deepEqual(lines, [
    { time: 2.3, text: '重复' }, { time: 5.3, text: '下一句' },
    { time: 8, text: '' }, { time: 62.345, text: '重复' },
  ]);
});

test('follows playback, timestamp boundaries and seeking in either direction', () => {
  const lines = parseLyrics('[00:02]第一句\n[00:05]第二句\n[00:09]第三句');
  for (const [position, expected] of [[0, -1], [2, 0], [4.99, 0], [5, 1], [90, 2], [3, 0], [0, -1]]) {
    assert.equal(activeLyricIndex(lines, position), expected);
  }
});

test('handles empty lyrics and keeps plain lyrics without inventing timestamps', () => {
  assert.deepEqual(parseLyrics(''), []);
  const plain = parseLyrics('[ti:标题]\n纯文本歌词\n第二行');
  assert.deepEqual(plain, [{ time: null, text: '纯文本歌词' }, { time: null, text: '第二行' }]);
  assert.equal(activeLyricIndex(plain, 100), -1);
  assert.equal(activeLyricIndex([], 100), -1);
});
