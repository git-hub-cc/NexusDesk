import test from "node:test";
import assert from "node:assert/strict";
import { selectTreeNode } from "../src/components/explorer/treeInteraction.ts";

function clickDirectory(tree, id, detail, modifiers = {}) {
  selectTreeNode({ detail, stopPropagation() {}, ...modifiers }, {
    tree,
    id,
    data: {},
    isLeaf: false,
    select() {},
    selectMulti() {},
    selectContiguous() {},
    toggle: () => tree.toggled.push(id),
  });
}

test("repeated clicks toggle a directory once per click sequence", () => {
  const tree = { props: {}, toggled: [] };
  clickDirectory(tree, "A", 1);
  clickDirectory(tree, "A", 2);
  clickDirectory(tree, "A", 3);
  assert.deepEqual(tree.toggled, ["A"]);

  clickDirectory(tree, "A", 1);
  assert.deepEqual(tree.toggled, ["A", "A"]);
});

test("clicks on adjacent directories toggle both even when the click count increases", () => {
  const tree = { props: {}, toggled: [] };
  clickDirectory(tree, "A", 1);
  clickDirectory(tree, "B", 2);
  assert.deepEqual(tree.toggled, ["A", "B"]);
});

test("modifier clicks do not suppress the next plain click", () => {
  for (const modifiers of [{ ctrlKey: true }, { shiftKey: true }]) {
    const tree = { props: {}, toggled: [] };
    clickDirectory(tree, "A", 1, modifiers);
    assert.deepEqual(tree.toggled, []);
    clickDirectory(tree, "A", 2);
    assert.deepEqual(tree.toggled, ["A"]);
  }
});

test("trees with matching directory IDs track clicks independently", () => {
  const firstTree = { props: {}, toggled: [] };
  const secondTree = { props: {}, toggled: [] };
  clickDirectory(firstTree, "A", 1);
  clickDirectory(secondTree, "A", 2);
  assert.deepEqual(firstTree.toggled, ["A"]);
  assert.deepEqual(secondTree.toggled, ["A"]);
});
