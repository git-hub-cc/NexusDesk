import test from "node:test";
import assert from "node:assert/strict";
import { selectTreeNode, selectVisibleTreeNode } from "../src/components/explorer/treeInteraction.ts";

function makeTree() {
  return { props: {}, toggled: [], focus() {}, setSelection() {} };
}

function clickDirectory(tree, id, detail, modifiers = {}) {
  selectTreeNode({ detail, stopPropagation() {}, ...modifiers }, {
    tree,
    id,
    data: {},
    isLeaf: false,
    isSelectable: true,
    selectMulti() {},
    selectContiguous() {},
    toggle: () => tree.toggled.push(id),
  });
}

test("clicking a visible file selects it and focuses it without requesting a scroll", () => {
  const calls = [];
  const tree = {
    props: {},
    focus: (node, options) => calls.push(["focus", node.id, options]),
    setSelection: selection => calls.push(["selection", selection]),
  };
  const node = { tree, id: "last", data: {}, isLeaf: true, isSelectable: true };

  selectTreeNode({ detail: 1, stopPropagation() {} }, node);

  assert.deepEqual(calls, [
    ["focus", "last", { scroll: false }],
    ["selection", { ids: ["last"], anchor: "last", mostRecent: "last" }],
  ]);
});

test("focusing an unselectable visible node preserves the selection", () => {
  const calls = [];
  const tree = {
    focus: (node, options) => calls.push([node.id, options]),
    setSelection: () => assert.fail("Selection must stay unchanged"),
  };
  selectVisibleTreeNode({ tree, id: "disabled", isSelectable: false });
  assert.deepEqual(calls, [["disabled", { scroll: false }]]);
});

test("repeated clicks toggle a directory once per click sequence", () => {
  const tree = makeTree();
  clickDirectory(tree, "A", 1);
  clickDirectory(tree, "A", 2);
  clickDirectory(tree, "A", 3);
  assert.deepEqual(tree.toggled, ["A"]);

  clickDirectory(tree, "A", 1);
  assert.deepEqual(tree.toggled, ["A", "A"]);
});

test("clicks on adjacent directories toggle both even when the click count increases", () => {
  const tree = makeTree();
  clickDirectory(tree, "A", 1);
  clickDirectory(tree, "B", 2);
  assert.deepEqual(tree.toggled, ["A", "B"]);
});

test("modifier clicks do not suppress the next plain click", () => {
  for (const modifiers of [{ ctrlKey: true }, { shiftKey: true }]) {
    const tree = makeTree();
    clickDirectory(tree, "A", 1, modifiers);
    assert.deepEqual(tree.toggled, []);
    clickDirectory(tree, "A", 2);
    assert.deepEqual(tree.toggled, ["A"]);
  }
});

test("trees with matching directory IDs track clicks independently", () => {
  const firstTree = makeTree();
  const secondTree = makeTree();
  clickDirectory(firstTree, "A", 1);
  clickDirectory(secondTree, "A", 2);
  assert.deepEqual(firstTree.toggled, ["A"]);
  assert.deepEqual(secondTree.toggled, ["A"]);
});
