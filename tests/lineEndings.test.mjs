import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { convertLineEndings, detectLineEnding, preserveLineEndings } from "../src/utils/lineEndings.ts";

test("keeps CRLF and a trailing newline after editing", () => {
  assert.equal(preserveLineEndings("first\r\nsecond\r\n", "first\nchanged\n"), "first\r\nchanged\r\n");
});

test("preserves existing mixed separators and converts them explicitly", () => {
  const original = "first\r\nsecond\nthird\rlast";
  assert.equal(detectLineEnding(original), "混合");
  assert.equal(preserveLineEndings(original, "first\nsecond!\nthird\nlast"), "first\r\nsecond!\nthird\rlast");
  assert.equal(convertLineEndings(original, "CRLF"), "first\r\nsecond\r\nthird\r\nlast");
});

test("uses editor change ranges for repeated lines with different separators", () => {
  const editor = EditorState.create({ doc: "same\nsame\nsame\nlast" });
  const edit = editor.update({ changes: { from: 0, to: 5 } });
  assert.equal(preserveLineEndings("same\r\nsame\nsame\rlast", edit.newDoc.toString(), {
    before: editor.doc, changes: edit.changes,
  }), "same\nsame\rlast");
});
