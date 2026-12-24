import assert from "node:assert/strict";
import test from "node:test";
import { addInlineDiff } from "../src/features/git/utils/gitDiff.ts";

const cell = (text, index) => ({ number: index + 1, text, changed: true });

function compare(left, right, kind = "modified") {
  const removed = left.map(cell);
  const added = right.map(cell);
  const rows = Array.from({ length: Math.max(left.length, right.length) }, (_, index) => ({
    left: removed[index], right: added[index],
  }));
  return addInlineDiff({
    rows, binary: false,
    changes: [{
      start: 0, end: rows.length - 1, leftLine: 1, rightLine: 1,
      leftCount: left.length, rightCount: right.length, kind,
    }],
  });
}

const highlights = cell => cell.inlineChanges?.map(({ from, to }) => cell.text.slice(from, to));

test("aligns multiple modified lines around an inserted line", () => {
  const { rows, changes } = compare(
    ["port = 8080", "retries = 3"],
    ["port = 8081", "# comment", "retries = 5"],
  );
  assert.deepEqual(rows.map(row => [row.left?.number, row.right?.number]), [
    [1, 1], [undefined, 2], [2, 3],
  ]);
  assert.deepEqual(rows.map(row => [row.left && highlights(row.left), highlights(row.right)]), [
    [["0"], ["1"]], [undefined, undefined], [["3"], ["5"]],
  ]);
  assert.equal(changes[0].end, 2);
});

test("keeps separated changes and complete Unicode graphemes", () => {
  const { rows: [row] } = compare(["名称：👩‍💻，值为 e\u0301！\r"], ["名称：👩‍🔬，值为 e\u0300？"]);
  assert.deepEqual(highlights(row.left), ["👩‍💻", "e\u0301！"]);
  assert.deepEqual(highlights(row.right), ["👩‍🔬", "e\u0300？"]);
});

test("updates navigation row indices when alignment inserts placeholders", () => {
  const result = compare(["port = 8080", "old"], ["new", "port = 8081"]);
  assert.equal(result.changes[0].end, 2);
  assert.deepEqual(result.rows.map(row => [row.left?.number, row.right?.number]), [
    [undefined, 1], [1, 2], [2, undefined],
  ]);
});

test("preserves line highlights for added, removed, unrelated, and oversized lines", () => {
  const large = "x".repeat(1000);
  for (const model of [
    compare([], ["new"], "added"),
    compare(["old"], [], "removed"),
    compare(["abc"], ["xyz"]),
    compare([large + "a"], [large + "b"]),
  ]) {
    assert.equal(model.rows.length, 1);
    for (const cell of [model.rows[0].left, model.rows[0].right].filter(Boolean)) {
      assert.equal(cell.changed, true);
      assert.equal(cell.inlineChanges, undefined);
    }
  }
});
