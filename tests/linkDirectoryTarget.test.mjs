import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const compiled = ts.transpileModule(readFileSync(new URL("../src/features/files/utils/linkDirectoryTarget.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let hit = null;
  const context = { exports: {}, setTimeout, clearTimeout, document: { elementFromPoint: () => hit } };
  vm.runInNewContext(compiled, context);
  const { registerLinkDirectoryTarget, createLinkDirectoryHover } = context.exports;
  const row = id => {
    const classes = new Set();
    let opens = 0;
    const element = {
      dataset: { linkDirectory: id },
      isConnected: true,
      classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
      closest: () => element,
    };
    registerLinkDirectoryTarget(element, () => opens++);
    return { element, classes, opens: () => opens };
  };
  const hover = createLinkDirectoryHover();
  t.after(() => hover.clear());
  return { hover, row, registerLinkDirectoryTarget, hit: element => { hit = element; } };
}

test("directory dwell opens once after 500ms despite movement within its row", t => {
  const { hover, row, hit } = setup(t);
  const directory = row("parent");
  hit(directory.element);
  hover.update(directory.element, 10, 10);
  t.mock.timers.tick(300);
  const icon = { closest: () => directory.element };
  hit(icon);
  hover.update(icon, 20, 10);
  t.mock.timers.tick(199);
  assert.equal(directory.opens(), 0);
  t.mock.timers.tick(1);
  assert.equal(directory.opens(), 1);
  hover.update(directory.element, 25, 10);
  t.mock.timers.tick(600);
  assert.equal(directory.opens(), 1);
});

test("moving between directories cancels the old timer and allows nested expansion", t => {
  const { hover, row, hit } = setup(t);
  const parent = row("parent");
  const child = row("parent/child");
  hit(parent.element);
  hover.update(parent.element, 10, 10);
  t.mock.timers.tick(200);
  hit(child.element);
  hover.update(child.element, 10, 34);
  assert.equal(parent.classes.size, 0);
  t.mock.timers.tick(500);
  assert.equal(parent.opens(), 0);
  assert.equal(child.opens(), 1);
  hit(parent.element);
  hover.update(parent.element, 10, 10);
  t.mock.timers.tick(500);
  assert.equal(parent.opens(), 1);
});

test("leaving a directory or ending the drag cancels expansion and feedback", t => {
  const { hover, row, hit } = setup(t);
  const directory = row("parent");
  hit(directory.element);
  hover.update(directory.element, 10, 10);
  hover.update(null, 100, 100);
  t.mock.timers.tick(600);
  assert.equal(directory.opens(), 0);
  assert.equal(directory.classes.size, 0);
  hover.update(directory.element, 10, 10);
  hover.clear();
  hover.clear();
  t.mock.timers.tick(600);
  assert.equal(directory.opens(), 0);
  assert.equal(directory.classes.size, 0);
});

test("recycled, detached or scrolled-away rows cannot open stale targets", t => {
  const { hover, row, hit } = setup(t);
  for (const invalidate of [
    element => { element.dataset.linkDirectory = "other"; },
    element => { element.isConnected = false; },
    () => hit(null),
  ]) {
    const directory = row("parent");
    hit(directory.element);
    hover.update(directory.element, 10, 10);
    invalidate(directory.element);
    t.mock.timers.tick(500);
    assert.equal(directory.opens(), 0);
    assert.equal(directory.classes.size, 0);
  }
});

test("expansion uses the current tree callback after a rerender", t => {
  const { hover, row, hit, registerLinkDirectoryTarget } = setup(t);
  const directory = row("category:folder");
  let currentOpens = 0;
  hit(directory.element);
  hover.update(directory.element, 10, 10);
  registerLinkDirectoryTarget(directory.element, () => currentOpens++);
  t.mock.timers.tick(500);
  assert.equal(directory.opens(), 0);
  assert.equal(currentOpens, 1);
});
