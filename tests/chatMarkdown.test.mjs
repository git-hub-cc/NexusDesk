import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

const source = readFileSync(new URL("../src/components/chat/ChatMarkdown.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const require = createRequire(import.meta.url);
const exports = {};
new Function("require", "exports", code)(name => {
  if (name === "react-markdown") return { __esModule: true, default: Markdown };
  if (name === "remark-gfm") return { __esModule: true, default: remarkGfm };
  return require(name);
}, exports);
const render = content => renderToStaticMarkup(React.createElement(exports.ChatMarkdown, { content }));

test("多个代码块各有复制按钮，行内代码不增加按钮", () => {
  const html = render("`inline`\n\n```js\nconst a = 1;\n```\n\n```\n中文\n```");
  assert.equal((html.match(/复制代码/g) ?? []).length, 2);
  assert.match(html, /<code>inline<\/code>/);
  assert.match(html, /const a = 1;/);
  assert.match(html, /中文/);
});

test("未闭合代码块和 GFM 表格可渲染，HTML 与危险链接不执行", () => {
  assert.match(render("```ts\nlet a"), /复制代码/);
  const html = render("|a|b|\n|-|-|\n|1|2|\n\n<script>alert(1)</script>\n\n[x](javascript:alert%281%29)");
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<script|href="javascript:/);
});
