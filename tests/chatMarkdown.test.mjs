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
const openedTabs = [];
const workspace = {
  rootPath: "C:/project",
  openTab: (tab, options) => openedTabs.push({ tab, options }),
};
class LinkTarget {
  constructor(href) { this.href = href; }
  closest(selector) {
    assert.equal(selector, "a");
    return { getAttribute: name => name === "href" ? this.href : null };
  }
}
new Function("require", "exports", "Element", code)(name => {
  if (name === "react-markdown") return { __esModule: true, default: Markdown };
  if (name === "remark-gfm") return { __esModule: true, default: remarkGfm };
  if (name === "@/stores/workspaceStore") return { useWorkspaceStore: { getState: () => workspace } };
  if (name === "@/utils/dialogs") return { showError: assert.fail };
  return require(name);
}, exports, LinkTarget);
const render = content => renderToStaticMarkup(React.createElement(exports.ChatMarkdown, { content, pane: "left" }));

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

test("网页链接阻止默认导航并在对话所在分屏打开，邮件链接保留默认行为", () => {
  const onClick = exports.ChatMarkdown.type({ content: "", pane: "right" }).props.onClick;
  let prevented = false;
  const preventDefault = () => { prevented = true; };
  onClick({ button: 0, target: new LinkTarget("mailto:user@example.com"), preventDefault });
  assert.equal(prevented, false);
  assert.equal(openedTabs.length, 0);

  const url = "https://example.com/page?q=1#section";
  onClick({ button: 0, target: new LinkTarget(url), preventDefault });
  assert.equal(prevented, true);
  assert.equal(openedTabs.length, 1);
  const [{ tab, options }] = openedTabs;
  assert.match(tab.id, /^browser:/);
  assert.equal(tab.path, tab.id);
  assert.equal(tab.title, "example.com");
  assert.deepEqual(tab.browser, { root: "C:/project", url });
  assert.deepEqual(options, { pane: "right" });
});

test("对话链接中键打开左侧分屏，右键和已处理的点击不重复打开", () => {
  openedTabs.length = 0;
  const { onClick, onAuxClick } = exports.ChatMarkdown.type({ content: "", pane: "left" }).props;
  const target = new LinkTarget("http://example.org/path");
  onClick({ button: 0, target, defaultPrevented: true, preventDefault: assert.fail });
  onAuxClick({ button: 2, target, preventDefault: assert.fail });
  assert.equal(openedTabs.length, 0);
  let prevented = false;
  onAuxClick({ button: 1, target, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(openedTabs.length, 1);
  assert.deepEqual(openedTabs[0].options, { pane: "left" });
});
