import test from "node:test";
import assert from "node:assert/strict";
import { moduleUrl, pathsUrl } from "./helpers/loadSource.mjs";
const { createGraphDataResource, findGraphFile } = await import(moduleUrl("features/graph/utils/graphData.ts", { "../../../utils/paths": pathsUrl }));

test("graph location matches external files and skips missing entries", () => {
  const path = "C:/External/Guide.tree";
  const category = { files: [path], missingFiles: [] };
  assert.equal(findGraphFile(category, "c:\\external\\guide.tree"), path);
  assert.equal(findGraphFile({ ...category, missingFiles: [path] }, path), undefined);
});

test("graph consumers share backend queries and expose partial errors", async () => {
  let queries = 0;
  const resource = createGraphDataResource({
    root: () => "project",
    query: async () => { queries++; return { categories: [], counts: { shared: 2 }, error: "unreadable file" }; },
  });
  const first = resource.refresh();
  assert.equal(first, resource.refresh());
  await first;
  assert.equal(queries, 1);
  assert.equal(resource.getSnapshot().counts.get("shared"), 2);
  assert.equal(resource.getSnapshot().error, "unreadable file");
});

test("invalidated queries and workspace switches cannot publish stale results", async () => {
  let root = "first";
  let finish;
  let queries = 0;
  const result = name => ({ categories: [{ name }], counts: {}, error: "" });
  const resource = createGraphDataResource({
    root: () => root,
    query: () => ++queries === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(result(root)),
  });
  const stale = resource.refresh();
  resource.invalidate();
  await resource.refresh();
  finish(result("stale"));
  await stale;
  assert.equal(resource.getSnapshot().categories[0].name, "first");
  root = "second";
  await resource.refresh();
  assert.equal(resource.getSnapshot().categories[0].name, "second");
  root = null;
  await resource.refresh();
  assert.equal(resource.getSnapshot().counts.size, 0);
});
