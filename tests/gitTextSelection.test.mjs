import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/git/GitPanel.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("GitPanel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let clickSource;
let historySource;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "navigateMessageHistory") {
    historySource = node.getText(ast);
  }
  if (ts.isJsxOpeningElement(node) && node.tagName.getText(ast) === "button"
      && node.attributes.properties.some(prop => prop.name?.getText(ast) === "data-allow-text-selection")) {
    const click = node.attributes.properties.find(prop => prop.name?.getText(ast) === "onClick");
    clickSource = click.initializer.expression.getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(clickSource && historySource);

function clickCommit(selection, detail = 1) {
  const selected = [];
  const commit = { id: "abc123" };
  const run = new Function("window", "selectRevision", "c", `return (${clickSource});`)(
    { getSelection: () => selection }, value => selected.push(value), commit,
  );
  run({ detail, currentTarget: { contains: node => node.inside } });
  return selected;
}

test("dragging a selection in commit history does not switch the preview", () => {
  const inside = { inside: true };
  const outside = { inside: false };
  for (const [anchorNode, focusNode] of [[inside, inside], [inside, outside], [outside, inside]]) {
    assert.deepEqual(clickCommit({ isCollapsed: false, anchorNode, focusNode }), []);
  }
});

test("ordinary clicks and keyboard activation still open the commit", () => {
  const outside = { inside: false };
  for (const selection of [null, { isCollapsed: true },
    { isCollapsed: false, anchorNode: outside, focusNode: outside }]) {
    assert.equal(clickCommit(selection).length, 1);
  }
  assert.equal(clickCommit({ isCollapsed: false, anchorNode: { inside: true } }, 0).length, 1);
});

test("read-only commit descriptions preserve native arrow keys without changing the draft", () => {
  const compiled = ts.transpileModule(`${historySource}\nreturn navigateMessageHistory;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const navigate = new Function(compiled)();
  for (const key of ["ArrowUp", "ArrowDown"]) {
    navigate({ currentTarget: { readOnly: true }, key,
      preventDefault() { assert.fail("read-only navigation must preserve selection behavior"); },
    });
  }
});

test("historical commit descriptions expose a focusable read-only textarea", () => {
  for (const [path, value] of [
    ["git/GitPanel.tsx", "revision.message"],
    ["editor/git/GitHistoryDialog.tsx", "entry.commit.message"],
  ]) {
    const code = readFileSync(new URL(`../src/components/${path}`, import.meta.url), "utf8");
    const tree = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function findDescription(node) {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree) === "textarea") {
        const attributes = new Map(node.attributes.properties.map(prop => [prop.name?.getText(tree), prop.initializer?.getText(tree)]));
        if (attributes.get("aria-label") === '"历史提交说明"') return attributes;
      }
      return ts.forEachChild(node, findDescription);
    }
    const description = findDescription(tree);
    assert.ok(description, path);
    assert.equal(description.get("value"), `{${value}}`);
    assert.equal(description.has("readOnly"), true);
    assert.equal(description.has("disabled"), false);
    assert.equal(description.has("tabIndex"), false);
  }
});
