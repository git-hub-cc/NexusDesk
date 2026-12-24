import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language';
import { classHighlighter, highlightTree } from '@lezer/highlight';

const dependencies = Object.fromEntries(await Promise.all([
  '@codemirror/language', '@codemirror/lang-markdown', '@codemirror/language-data',
  '@lezer/highlight', '@codemirror/state', '@codemirror/autocomplete',
  '@codemirror/view', '@codemirror/legacy-modes/mode/javascript',
].map(async name => [name, await import(name)])));
const modules = new Map();
function loadModule(name) {
  if (modules.has(name)) return modules.get(name);
  const source = fs.readFileSync(new URL(`../src/components/editor/code/${name}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require: path => path.startsWith('./') ? loadModule(path.slice(2)) : dependencies[path],
  });
  modules.set(name, exports);
  return exports;
}
const { languageForPath } = loadModule('syntaxHighlight');

async function highlights(path, doc) {
  const state = EditorState.create({ doc, extensions: [await languageForPath(path)] });
  const tree = state.facet(language) ? ensureSyntaxTree(state, doc.length, 1000) : syntaxTree(state);
  assert.ok(tree, '语法树应完成解析');
  const tokens = [];
  highlightTree(tree, classHighlighter, (from, to, style) => {
    tokens.push([doc.slice(from, to), style]);
  });
  return tokens;
}

test('QML 文件高亮声明、类型、属性绑定和内嵌 JavaScript', async () => {
  const tokens = await highlights('C:\\project\\Main.QML', `import QtQuick 2.15
pragma ComponentBehavior: Bound
Rectangle {
  required property string title: "Hello"
  readonly property int count: 2
  property var items: []
  signal activated(string message)
  anchors.fill: parent
  onActivated: {
    const pattern = /hello/i;
    if (count > 0) console.log(title);
    var enabled = true;
  }
}`);
  for (const [text, style] of [
    ['import', 'tok-keyword'], ['pragma', 'tok-keyword'],
    ['required', 'tok-keyword'], ['property', 'tok-keyword'],
    ['readonly', 'tok-keyword'], ['signal', 'tok-keyword'],
    ['Rectangle', 'tok-typeName'], ['string', 'tok-typeName'],
    ['int', 'tok-typeName'], ['var', 'tok-typeName'],
    ['title', 'tok-propertyName'], ['fill', 'tok-propertyName'],
    ['"Hello"', 'tok-string'], ['2', 'tok-number'],
    ['const', 'tok-keyword'], ['if', 'tok-keyword'], ['var', 'tok-keyword'],
    ['/hello/i', 'tok-string'],
  ]) {
    assert.ok(tokens.some(token => token[0] === text && token[1].includes(style)), `${text}: ${style}`);
  }
});

test('QML 多行注释和字符串中的关键字保持原有高亮', async () => {
  const tokens = await highlights('Main.qml', `Item {
  /* property string fake:
     signal activated() */
  property string text: "property Rectangle // comment"
  // Rectangle property
}`);
  assert.ok(tokens.some(([text, style]) => text.includes('signal activated()') && style.includes('tok-comment')));
  assert.ok(tokens.some(([text, style]) => text === '"property Rectangle // comment"' && style.includes('tok-string')));
  assert.ok(tokens.some(([text, style]) => text.includes('// Rectangle property') && style.includes('tok-comment')));
});

test('QML 多行字符串中的注释标记不影响后续声明', async () => {
  for (const quote of ['"', "'"]) {
    const tokens = await highlights('Main.qml', `Item {
  property string text: ${quote}first

  /* literal text
  // property int fake: 1
  escaped \\${quote} quote
  last${quote}; property int count: 2
  property string title: "ok"
}`);
    for (const text of ['/* literal text', '// property int fake: 1', `escaped \\${quote} quote`]) {
      assert.ok(tokens.some(([value, style]) => value.includes(text) && style.includes('tok-string')), text);
    }
    assert.ok(!tokens.some(([, style]) => style.includes('tok-comment')));
    assert.ok(tokens.some(([text, style]) => text === 'count' && style.includes('tok-propertyName')));
    assert.ok(tokens.some(([text, style]) => text === '2' && style.includes('tok-number')));
    assert.ok(tokens.some(([text, style]) => text === '"ok"' && style.includes('tok-string')));
  }
});

test('QML 字符串的续行反斜杠不会破坏后续 JavaScript 和模板字符串', async () => {
  const tokens = await highlights('Main.qml', 'Item {\n' +
    '  property string text: "first\\\n' +
    '\\"quoted\\"\n' +
    'last"\n' +
    '  onClicked: { const pattern = /hello/i; console.log(`Hello ${name}`); }\n' +
    '  // actual comment\n' +
    '}');
  assert.ok(tokens.some(([text, style]) => text.includes('\\"quoted\\"') && style.includes('tok-string')));
  assert.ok(tokens.some(([text, style]) => text === 'const' && style.includes('tok-keyword')));
  assert.ok(tokens.some(([text, style]) => text === '/hello/i' && style.includes('tok-string')));
  assert.ok(tokens.some(([text, style]) => text === '`Hello ${' && style.includes('tok-string')));
  assert.ok(tokens.some(([text, style]) => text === 'name' && style.includes('tok-variableName')));
  assert.ok(tokens.some(([text, style]) => text.includes('// actual comment') && style.includes('tok-comment')));
});

test('Markdown QML 围栏复用语言支持，其他语言和未知扩展名保持可用', async () => {
  await languageForPath('Main.qml');
  const tokens = await highlights('README.md', '```qml\nRectangle { property int count: 2 }\n```');
  assert.ok(tokens.some(([text, style]) => text === 'Rectangle' && style.includes('tok-typeName')));
  assert.ok(tokens.some(([text, style]) => text === 'property' && style.includes('tok-keyword')));
  assert.ok((await highlights('main.js', 'const value = "hello";')).some(([text, style]) => text === 'const' && style.includes('tok-keyword')));
  assert.equal((await highlights('main.unknown', 'property int count: 2')).length, 0);
});
