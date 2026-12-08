import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/search/HighlightedText.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const exports = {};
new Function("require", "exports", code)(createRequire(import.meta.url), exports);

test("路径高亮使用后端返回的 UTF-16 区间", () => {
  const html = renderToStaticMarkup(createElement(exports.HighlightedText, {
    text: "😀/src/File[1].txt",
    query: "(?i)src/file\\[1\\]\\.txt",
    options: { regex: true },
    matchRange: [3, 18],
  }));
  assert.equal(html, '😀/<mark class="font-semibold">src/File[1].txt</mark>');
});
