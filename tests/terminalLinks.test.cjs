const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const source = fs.readFileSync(`${__dirname}/../src/features/terminal/utils/terminalLinks.ts`, 'utf8');
const context = { exports: {}, URL };
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, context);
const { terminalFileLinks, resolveLocalTerminalLink, resolveTerminalPath } = context.exports;

test('real xterm buffer preserves complete links across wrapping and resize', async () => {
  const { Terminal } = require('@xterm/xterm');
  const terminal = new Terminal({ cols: 16, rows: 24, allowProposedApi: true });
  try {
    const path = 'C:/projects/very-long-directory/main.ts';
    await new Promise(resolve => terminal.write(`output\r\n${path}:12:3\r\n`, resolve));
    for (const cols of [16, 9, 30, 80]) {
      terminal.resize(cols, 24);
      const buffer = terminal.buffer.active;
      let segments = 0;
      for (let row = 1; row <= buffer.length; row++) {
        for (const link of context.exports.terminalBufferFileLinks(buffer, row, cols)) {
          segments++;
          assert.equal(link.path, path);
          assert.equal(link.line, 12);
          assert.equal(link.column, 3);
          assert.equal(link.text, `${path}:12:3`);
          assert.ok(link.range.start.y <= row && link.range.end.y >= row);
        }
      }
      assert.ok(segments > 0, `no links at width ${cols}`);
    }
  } finally {
    terminal.dispose();
  }
});

function wrappedBuffer(text, cols) {
  const rows = [];
  for (const char of text) {
    const width = char.codePointAt(0) > 0xff ? 2 : 1;
    if (!rows.length || rows.at(-1).length + width > cols) rows.push([]);
    rows.at(-1).push({ getChars: () => char, getWidth: () => width });
    if (width === 2) rows.at(-1).push({ getChars: () => '', getWidth: () => 0 });
  }
  return { length: rows.length, getLine: row => rows[row] && ({
    isWrapped: row > 0,
    getCell: col => rows[row][col] ?? { getChars: () => '', getWidth: () => 1 },
  }) };
}

test('recovers local ConPTY bundle paths when a repaint loses soft wrap flags', async () => {
  const { Terminal } = require('@xterm/xterm');
  const first = String.raw`        C:\Users\user\Desktop\NexusDeskTmp\src-tauri\target\release\bun`;
  const tail = String.raw`dle\nsis\NexusDesk_0.1.2_x64-setup.exe`;
  const path = first.trimStart() + tail;
  const terminal = new Terminal({ cols: first.length, rows: 12, allowProposedApi: true });
  try {
    await new Promise(resolve => terminal.write(
      `    Finished 1 bundle at:\r\n${first}\r\n${tail} (33.13 MiB)\r\n\r\nPS C:\\Users\\user\\Desktop\\NexusDeskTmp> `, resolve));
    assert.equal(terminal.buffer.active.getLine(2).isWrapped, false);
    for (const row of [2, 3]) {
      const links = context.exports.terminalBufferFileLinks(terminal.buffer.active, row, terminal.cols, true);
      assert.equal(links.length, 1);
      assert.equal(links[0].path, path);
      assert.equal(links[0].range.start.y, 2);
      assert.equal(links[0].range.end.y, 3);
      assert.equal(links[0].range.end.x, tail.length);
    }
    assert.equal(context.exports.terminalBufferFileLinks(terminal.buffer.active, 3, terminal.cols).length, 0);
  } finally {
    terminal.dispose();
  }
});

test('recovers exact Codex installer link ranges without including padding, size or punctuation', async () => {
  const { Terminal } = require('@xterm/xterm');
  const head = String.raw`C:\Users\user\Desktop\NexusDesk\src-tauri\target\rust-`;
  const tail = String.raw`1.100.1\release\bundle\nsis\NexusDesk_0.1.48_x64-setup.exe`;
  for (const suffix of [' (43.58 MiB)', ';', '；', ',', '.', '; (43.58 MiB)', ' (43.58 MiB);', '']) {
    const terminal = new Terminal({ cols: 90, rows: 8, allowProposedApi: true });
    try {
      await new Promise(resolve => terminal.write(
        ` › ${head}  \r\n   ${tail}${suffix}  \r\n › C:\\work\\other.exe;\r\n   bin\\another.exe (1 MiB)\r\n`, resolve));
      const buffer = terminal.buffer.active;
      assert.equal(buffer.getLine(1).isWrapped, false);
      for (const row of [1, 2]) {
        const links = context.exports.terminalBufferFileLinks(buffer, row, terminal.cols, true, true);
        assert.equal(links.length, 1, suffix);
        const [link] = links;
        assert.equal(link.path, head + tail);
        assert.equal(link.text, head + tail);
        assert.deepEqual(Array.from(link.rowRanges, ({ start, end }) => [start.x, start.y, end.x, end.y]), [
          [4, 1, 3 + head.length, 1],
          [4, 2, 3 + tail.length, 2],
        ]);
      }
      assert.equal(context.exports.terminalBufferFileLinks(buffer, 3, terminal.cols, true, true)[0].path, 'C:\\work\\other.exe');
      assert.equal(context.exports.terminalBufferFileLinks(buffer, 4, terminal.cols, true, true).length, 0);
      assert.equal(context.exports.terminalBufferFileLinks(buffer, 2, terminal.cols, true).length, 0);
    } finally {
      terminal.dispose();
    }
  }
});

test('reassembles full paths and source positions after terminal reflow', () => {
  const text = 'error C:/projects/a-long-directory/main.ts:12:3';
  for (const cols of [12, 20, 80]) {
    const buffer = wrappedBuffer(text, cols);
    for (let row = 1; row <= buffer.length; row++) {
      const links = context.exports.terminalBufferFileLinks(buffer, row, cols);
      assert.equal(links.length, 1);
      assert.equal(links[0].path, 'C:/projects/a-long-directory/main.ts');
      assert.equal(links[0].line, 12);
      assert.equal(links[0].column, 3);
      assert.equal(links[0].range.start.x, 7);
      assert.equal(links[0].range.end.y, Math.ceil(text.length / cols));
    }
  }
});

test('maps wide characters to terminal cells and keeps hard line breaks separate', () => {
  const buffer = wrappedBuffer('中文 C:/目录/main.ts', 10);
  const links = context.exports.terminalBufferFileLinks(buffer, 1, 10);
  assert.equal(links[0].path, 'C:/目录/main.ts');
  assert.equal(links[0].range.start.x, 6);
  const hard = wrappedBuffer('C:/work/other.ts', 8);
  const getLine = hard.getLine;
  hard.getLine = row => { const line = getLine(row); if (line) line.isWrapped = false; return line; };
  assert.equal(context.exports.terminalBufferFileLinks(hard, 2, 8).length, 0);
});

test('recognizes Node, Rust, Python, .NET and TypeScript source locations', () => {
  for (const [text, path, line, column] of [
    ['    at fn (C:/work/app.ts:12:4)', 'C:/work/app.ts', 12, 4],
    ['D:/src/main.rs:22:5', 'D:/src/main.rs', 22, 5],
    ['File "C:/tmp/a b.py", line 9', 'C:/tmp/a b.py', 9, 1],
    ['at fn in C:/work/Foo.cs:line 18', 'C:/work/Foo.cs', 18, 1],
    ['c:/src/app.ts(3,7): error', 'c:/src/app.ts', 3, 7],
    ['C:\\my project\\app.ts:8:2', 'C:\\my project\\app.ts', 8, 2],
  ]) {
    const links = terminalFileLinks(text);
    assert.equal(links.length, 1, text);
    assert.equal(links[0].path, path, text);
    assert.equal(links[0].line, line, text);
    assert.equal(links[0].column, column, text);
  }
});

test('links every wrapped segment with buffer coordinates and complete quoted paths', () => {
  const text = 'open "C:/my project/long directory/notes.md" then D:/src/main.ts:27:8';
  for (const cols of [5, 11, 23, 100]) {
    const wrapped = wrappedBuffer(text, cols);
    const offset = 4;
    const buffer = {
      length: offset + wrapped.length,
      getLine: row => row < offset
        ? { isWrapped: false, getCell: () => ({ getChars: () => '', getWidth: () => 1 }) }
        : wrapped.getLine(row - offset),
    };
    for (let row = 1; row <= buffer.length; row++) {
      const links = context.exports.terminalBufferFileLinks(buffer, row, cols);
      const expected = terminalFileLinks(text).filter(link => {
        const startRow = offset + Math.floor(link.start / cols) + 1;
        const endRow = offset + Math.floor((link.start + link.length - 1) / cols) + 1;
        return row >= startRow && row <= endRow;
      });
      assert.equal(links.length, expected.length);
      links.forEach((link, index) => {
        const original = expected[index];
        assert.equal(link.path, original.path);
        assert.equal(link.text, text.slice(original.start, original.start + original.length));
        assert.equal(link.range.start.x, original.start % cols + 1);
        assert.equal(link.range.start.y, offset + Math.floor(original.start / cols) + 1);
        assert.equal(link.range.end.x, (original.start + original.length - 1) % cols + 1);
        assert.equal(link.range.end.y, offset + Math.floor((original.start + original.length - 1) / cols) + 1);
      });
    }
  }
});

test('resolves relative paths without losing Windows drives or UNC roots', () => {
  assert.equal(resolveTerminalPath('../app.ts', 'C:/work/src'), 'C:/work/app.ts');
  assert.equal(resolveTerminalPath('src/app.ts', '/work'), '/work/src/app.ts');
  assert.equal(resolveTerminalPath('\\\\server\\share\\app.ts', null), '//server/share/app.ts');
  assert.throws(() => resolveTerminalPath('app.ts', null));
});

test('Codex source locations keep their full relative path through terminal wrapping', () => {
  const path = 'src-tauri/src/commands/browser/browser_downloads.rs';
  const text = '  - ' + path + ':727:4';
  assert.equal(terminalFileLinks(text).length, 0);
  assert.equal(terminalFileLinks('https://example.test/src/main.rs:27', true).length, 0);
  assert.equal(terminalFileLinks('src/main.rs:0 src/main.rs:1:0', true).length, 0);
  for (const cols of [16, 32, 80]) {
    const buffer = wrappedBuffer(text, cols);
    for (let row = 1; row <= buffer.length; row++) {
      const links = context.exports.terminalBufferFileLinks(buffer, row, cols, false, true);
      assert.equal(links.length, 1);
      assert.equal(links[0].path, path);
      assert.equal(links[0].line, 727);
      assert.equal(links[0].column, 4);
      assert.equal(links[0].source, true);
    }
  }
  const [link] = terminalFileLinks(path + ':727', true);
  assert.equal(link.line, 727);
  assert.equal(link.column, 1);
  assert.equal(resolveTerminalPath(link.path, 'C:/work/NexusDesk'), 'C:/work/NexusDesk/' + path);
});

test('recovers Codex source locations when ConPTY loses the wrap flag', async () => {
  const { Terminal } = require('@xterm/xterm');
  for (const [first, tail, path] of [
    ['  src/long-direc', 'tory/app.ts:12:3', 'src/long-directory/app.ts'],
    ['  src/app.t', 's:12:3', 'src/app.ts'],
    ['C:/work/long-direc', 'tory/app.ts:12:3', 'C:/work/long-directory/app.ts'],
    ['  C:/work/app.ts', ':12:3', 'C:/work/app.ts'],
    ['  src/app.ts:12', ':3', 'src/app.ts'],
  ]) {
    const terminal = new Terminal({ cols: first.length, rows: 6, allowProposedApi: true });
    try {
      await new Promise(resolve => terminal.write(first + '\r\n' + tail, resolve));
      const buffer = terminal.buffer.active;
      assert.equal(buffer.getLine(1).isWrapped, false);
      const cols = terminal.cols;
      assert.equal(context.exports.terminalBufferFileLinks(buffer, 1, cols, false, true).some(link => link.text === first.trimStart() + tail), false);
      for (const row of [1, 2]) {
        const links = context.exports.terminalBufferFileLinks(buffer, row, cols, true, true);
        assert.equal(links.length, 1);
        const [link] = links;
        assert.equal(link.path, path);
        assert.equal(link.line, 12);
        assert.equal(link.column, 3);
        assert.equal(link.text, first.trimStart() + tail);
        assert.equal(link.range.start.y, 1);
        assert.equal(link.range.end.y, 2);
        assert.equal(link.range.end.x, tail.length);
      }
    } finally {
      terminal.dispose();
    }
  }
});

test('keeps separate Codex paths on consecutive hard lines', async () => {
  const { Terminal } = require('@xterm/xterm');
  for (const [first, tail, firstPath, secondPath] of [
    ['C:/work/current.ts', 'src/next.ts:12', 'C:/work/current.ts', 'src/next.ts'],
    ['C:/work/current.ts;', 'src/next.ts:12', 'C:/work/current.ts', 'src/next.ts'],
    ['src/current.ts:10', 'src/next.ts:12', 'src/current.ts', 'src/next.ts'],
    ['C:/work/current.ts', 'D:/src/next.ts:12', 'C:/work/current.ts', 'D:/src/next.ts'],
  ]) {
    const terminal = new Terminal({ cols: first.length, rows: 6, allowProposedApi: true });
    try {
      await new Promise(resolve => terminal.write(first + '\r\n' + tail, resolve));
      for (const [row, path] of [[1, firstPath], [2, secondPath]]) {
        const links = context.exports.terminalBufferFileLinks(terminal.buffer.active, row, terminal.cols, true, true);
        assert.equal(links.length, 1);
        assert.equal(links[0].path, path);
        assert.equal(links[0].range.start.y, row);
        assert.equal(links[0].range.end.y, row);
      }
    } finally {
      terminal.dispose();
    }
  }
});

test('keeps semicolon separators outside terminal file links', () => {
  for (const [text, expected] of [
    ['C:/work/app.ts;', ['C:/work/app.ts']],
    ['C:/work/app.ts；', ['C:/work/app.ts']],
    ['"C:/work/app.ts";', ['C:/work/app.ts']],
    ['C:/work/app.ts; C:/work/other.ts:12', ['C:/work/app.ts', 'C:/work/other.ts:12']],
    ['C:/work/app.ts;C:/work/other.ts', ['C:/work/app.ts', 'C:/work/other.ts']],
    ['C:/work/app.ts; src/other.ts:12', ['C:/work/app.ts', 'src/other.ts:12']],
    ['C:/work/app.ts:12:3;src/other.ts:12', ['C:/work/app.ts:12:3', 'src/other.ts:12']],
    ['"C:/work/app.ts;"', ['C:/work/app.ts;']],
    ['C:/work/semi;colon/app.ts:12;', ['C:/work/semi;colon/app.ts:12']],
  ]) {
    const links = terminalFileLinks(text, true);
    assert.deepEqual(Array.from(links, link => text.slice(link.start, link.start + link.length)), expected, text);
  }
});

test('ignores ordinary output and invalid line numbers', () => {
  assert.equal(terminalFileLinks('listening on localhost:3000').length, 0);
  assert.equal(terminalFileLinks('C:/src/app.ts:0').length, 0);
  assert.equal(terminalFileLinks('C:/src/a.ts:1 D:/src/b.ts:2:3').length, 2);
});

test('recognizes plain terminal paths and quoted paths containing spaces', () => {
  for (const [text, path] of [
    ['saved C:\\work\\notes.md', 'C:\\work\\notes.md'],
    ['edit D:/src/main.ts', 'D:/src/main.ts'],
    ['"C:\\my project\\notes.md"', 'C:\\my project\\notes.md'],
    ["'D:/tmp/my notes.md'", 'D:/tmp/my notes.md'],

  ]) {
    const links = terminalFileLinks(text);
    assert.equal(links.length, 1, text);
    assert.equal(links[0].path, path);
    assert.equal(text.slice(links[0].start, links[0].start + links[0].length), path);
    assert.equal(links[0].line, 1);
  }
});

test('stops bare Windows paths at punctuation before adjacent prose', () => {
  const path = 'C:\\Users\\user\\.codex\\skills';
  for (const separator of [',', '，', '。', '、', '；', '：', '！', '？', '）', '」', '》']) {
    const text = `输出 ${path}${separator}并确认`;
    const [link, ...rest] = terminalFileLinks(text, true);
    assert.equal(rest.length, 0, text);
    assert.equal(link.path, path, text);
    assert.equal(text.slice(link.start, link.start + link.length), path, text);
  }
  const file = 'D:/work/data,2026.csv';
  const [directory, source] = terminalFileLinks(`${path}，再打开 ${file}:12:3。`, true);
  assert.equal(directory.path, path);
  assert.equal(source.path, file);
  assert.equal(source.line, 12);
  assert.equal(source.column, 3);
  const links = terminalFileLinks(`${path}，参见 src/main.ts:12`, true);
  assert.deepEqual(Array.from(links, link => link.path), [path, 'src/main.ts']);
});

test('keeps commas inside bare Windows paths and source positions', () => {
  for (const path of ['C:\\demo\\资料，归档\\main.ts', 'C:/demo/报告，最终版,data.md']) {
    for (const suffix of ['', ':12:3']) {
      const text = `输出 ${path}${suffix}，并确认`;
      const links = terminalFileLinks(text, true);
      assert.equal(links.length, 1, text);
      const [link] = links;
      assert.equal(link.path, path);
      assert.equal(text.slice(link.start, link.start + link.length), path + suffix);
      assert.equal(link.line, suffix ? 12 : 1);
      assert.equal(link.column, suffix ? 3 : 1);
    }
  }
});

test('checks the full local path when a bare comma could belong to an extensionless name', async () => {
  for (const comma of [',', '，']) {
    const fullPath = `C:/demo/资料${comma}归档`;
    const [link] = terminalFileLinks(fullPath);
    assert.equal(link.path, 'C:/demo/资料');
    for (const directory of [true, false]) {
      assert.equal(await resolveLocalTerminalLink(link, null, async path => {
        assert.equal(path, fullPath);
        return directory;
      }), fullPath);
    }
    assert.equal(await resolveLocalTerminalLink(link, null, async () => {
      throw new Error('file not found');
    }), 'C:/demo/资料');
    const [quoted] = terminalFileLinks(`"${fullPath}"`);
    let probes = 0;
    assert.equal(await resolveLocalTerminalLink(quoted, null, async () => { probes++; return true; }), fullPath);
    assert.equal(probes, 0);
  }
});

test('keeps punctuation and spaces inside explicit Windows file references', () => {
  const path = 'C:/my project/报告，最终版,data.md';
  for (const delimiter of ['"', "'", '`']) {
    const text = `查看 ${delimiter}${path}${delimiter}，并确认`;
    const [link, ...rest] = terminalFileLinks(text, true);
    assert.equal(rest.length, 0, text);
    assert.equal(link.path, path);
    assert.equal(text.slice(link.start, link.start + link.length), path);
  }
  const position = `${path}:12:3`;
  for (const reference of ['`' + position + '`', '`报告.md (' + position + ')`']) {
    const text = `查看 ${reference}，并确认`;
    const [link, ...rest] = terminalFileLinks(text, true);
    assert.equal(rest.length, 0, text);
    assert.equal(link.path, path);
    assert.equal(text.slice(link.start, link.start + link.length), position);
    assert.equal(link.line, 12);
    assert.equal(link.column, 3);
    assert.equal(link.source, true);
  }
});

test('keeps adjacent Chinese prose outside the wrapped file link range', () => {
  const path = 'C:/Users/user/.codex/skills';
  const cols = 12;
  const buffer = wrappedBuffer(`输出 ${path}，并确认。请检查路径`, cols);
  for (const row of [1, 2, 3]) {
    const [link, ...rest] = context.exports.terminalBufferFileLinks(buffer, row, cols, false, true);
    assert.equal(rest.length, 0);
    assert.equal(link.path, path);
    assert.equal(link.text, path);
    assert.equal(link.range.start.x, 6);
    assert.equal(link.range.start.y, 1);
    assert.equal(link.range.end.x, 8);
    assert.equal(link.range.end.y, 3);
  }
  assert.equal(context.exports.terminalBufferFileLinks(buffer, 4, cols, false, true).length, 0);
});

test('ignores paths that do not start with a drive and root separator', () => {
  for (const text of [
    'README.md', 'src/main.ts', './src/main.ts', '../main.ts',
    'src/main.rs:22:5', 'src/app.ts(3,7): error',
    'File "/tmp/a b.py", line 9', "'/tmp/my notes.md'",
    '/tmp/app.ts:3', 'C:notes.md',
    'file:///C:/work/app.ts:3', String.raw`\\server\share\app.ts`,
  ]) {
    assert.equal(terminalFileLinks(text).length, 0, text);
  }
});

test('keeps web URLs separate from Windows drive paths', () => {
  const url = 'https://github.com/Genymobile/scrcpy/blob/master/server/src/main/java/com/genymobile/scrcpy/CleanUp.java';
  for (const text of [url, `(${url})`, `${url}:12:3`, `"${url}"`, 'http://example.com/app.ts']) {
    assert.equal(terminalFileLinks(text).length, 0, text);
    assert.equal(context.exports.terminalUrlLinks(text).length, 1);
  }
  const links = terminalFileLinks(`${url} S:/work/app.ts`);
  assert.equal(links.length, 1);
  assert.equal(links[0].path, 'S:/work/app.ts');
  assert.equal(terminalFileLinks('prefixC:/work/app.ts').length, 0);
});

test('stops terminal URLs at Chinese punctuation before adjacent text', () => {
  const home = 'https://www.baidu.com/';
  const search = 'https://example.com:443/中文?q=a%2Cb&sort=asc#结果';
  for (const separator of ['。', '，', '、', '；', '：', '！', '？', '）', '」', '》']) {
    const text = `输出 ${home}${separator}如果有回调，就能在${search}。查看结果`;
    const links = context.exports.terminalUrlLinks(text);
    assert.equal(links.length, 2, separator);
    for (const [index, url] of [home, search].entries()) {
      const link = links[index];
      assert.equal(link.url, url, separator);
      assert.equal(text.slice(link.start, link.start + link.length), url, separator);
    }
  }
});

test('limits the clickable range to the URL when Chinese prose wraps', () => {
  const url = 'https://www.baidu.com/';
  const cols = 14;
  const buffer = wrappedBuffer(`输出 ${url}。如果有回调，就能在`, cols);
  for (const row of [1, 2]) {
    const links = context.exports.terminalBufferUrlLinks(buffer, row, cols);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, url);
    assert.equal(links[0].range.start.x, 6);
    assert.equal(links[0].range.start.y, 1);
    assert.equal(links[0].range.end.x, 13);
    assert.equal(links[0].range.end.y, 2);
  }
  assert.equal(context.exports.terminalBufferUrlLinks(buffer, 3, cols).length, 0);
});

test('recognizes slash-prefixed Windows paths and file URIs without changing highlight text', () => {
  for (const path of ['/C:/Users/user/Desktop/ReadGap/cat.html', 'file:///C:/my%20project/cat.html']) {
    const text = `cat.html (${path})`;
    const links = terminalFileLinks(text);
    assert.equal(links.length, 1);
    assert.equal(text.slice(links[0].start, links[0].start + links[0].length), path);
    assert.equal(resolveTerminalPath(links[0].path, null), path.startsWith('file:') ? 'C:/my project/cat.html' : 'C:/Users/user/Desktop/ReadGap/cat.html');
  }
});

test('maps complete URLs across real terminal wrapping, wide characters and resize', async () => {
  const { Terminal } = require('@xterm/xterm');
  const terminal = new Terminal({ cols: 16, rows: 40, allowProposedApi: true });
  const url = 'https://github.com/Genymobile/scrcpy/blob/master/server/src/main/java/com/genymobile/scrcpy/CleanUp.java';
  try {
    await new Promise(resolve => terminal.write(`中文 ${url}\r\n`, resolve));
    for (const cols of [16, 9, 30, 160]) {
      terminal.resize(cols, 40);
      let found = false;
      let range;
      for (let row = 1; row <= terminal.buffer.active.length; row++) {
        assert.equal(context.exports.terminalBufferFileLinks(terminal.buffer.active, row, cols).length, 0);
        const links = context.exports.terminalBufferUrlLinks(terminal.buffer.active, row, cols);
        for (const link of links) {
          found = true;
          assert.equal(link.url, url);
          assert.equal(link.text, url);
          assert.equal(link.range.start.x, 6);
          if (range) assert.deepEqual(link.range, range);
          range = link.range;
          assert.ok(range.start.y <= row && range.end.y >= row);
        }
      }
      assert.ok(found, `no URL at width ${cols}`);
    }
  } finally {
    terminal.dispose();
  }
});

test('recovers URLs after ConPTY repaint while preserving ordinary hard breaks', async () => {
  const { Terminal } = require('@xterm/xterm');
  const first = 'https://github.com/Genymobile/';
  const tail = 'scrcpy/blob/master/CleanUp.java';
  const terminal = new Terminal({ cols: first.length, rows: 12, allowProposedApi: true });
  try {
    await new Promise(resolve => terminal.write(`${first}\r\n${tail}\r\n`, resolve));
    for (const row of [1, 2]) {
      const links = context.exports.terminalBufferUrlLinks(terminal.buffer.active, row, terminal.cols, true);
      assert.equal(links.length, 1);
      assert.equal(links[0].url, first + tail);
      assert.equal(links[0].range.start.y, 1);
      assert.equal(links[0].range.end.y, 3);
    }
    assert.equal(context.exports.terminalBufferUrlLinks(terminal.buffer.active, 2, terminal.cols).length, 0);
  } finally {
    terminal.dispose();
  }
});
