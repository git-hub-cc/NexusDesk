import test from "node:test";
import assert from "node:assert/strict";
import { moduleUrl, pathsUrl } from "./helpers/loadSource.mjs";

const { findLogicalFile } = await import(moduleUrl("features/files/utils/fileTree.ts", { "../../../utils/paths": pathsUrl }));

test("logical location finds a deeply nested external file and skips hidden or missing entries", () => {
  const file = { id: "C:/External/Guide/Topics/Intro.md", isLeaf: true };
  const guide = { id: "C:/External/Guide", children: [{ id: "C:/External/Guide/Topics", children: [file] }] };
  const category = { id: "logical_docs", name: "Docs", children: [guide] };
  assert.equal(findLogicalFile([category], file.id.toLowerCase(), []), `${category.id}:${file.id}`);
  assert.equal(findLogicalFile([category], file.id, [[guide.id, category.name]]), undefined);
  file.missing = true;
  assert.equal(findLogicalFile([category], file.id, []), undefined);
});
