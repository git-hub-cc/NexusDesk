import test from "node:test";
import assert from "node:assert/strict";
import { moduleUrl } from "./helpers/loadSource.mjs";

const { buildTreeStatuses, treeStatusFor } = await import(moduleUrl("features/files/utils/fileTreeAppearance.ts"));

test("ignored files and directories do not mark their parents ignored", () => {
  const root = "C:\\project";
  const statuses = buildTreeStatuses([
    { path: "C:/project/parent/cache/", status: "ignored" },
    { path: "C:/project/parent/debug.log", status: "ignored" },
    { path: "C:/project/parent/readme.md", status: "clean" },
  ], root);

  assert.equal(treeStatusFor(root, statuses), undefined);
  assert.equal(treeStatusFor(root + "\\parent", statuses), undefined);
  assert.equal(treeStatusFor(root + "\\parent\\cache", statuses), "ignored");
  assert.equal(treeStatusFor(root + "\\parent\\debug.log", statuses), "ignored");
});

test("parents still show changes alongside ignored entries", () => {
  const root = "/project";
  const statuses = buildTreeStatuses([
    { path: "/project/parent/edited.md", status: "modified" },
    { path: "/project/parent/cache/", status: "ignored" },
  ], root);

  assert.equal(treeStatusFor(root, statuses), "modified");
  assert.equal(treeStatusFor("/project/parent", statuses), "modified");
  assert.equal(treeStatusFor("/project/parent/cache", statuses), "ignored");
});
