import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

test("tree diagnostics distinguish saved expansion, visible nodes and rendered rows", async t => {
  const source = readFileSync(new URL("../src/features/files/utils/treeDiagnostics.ts", import.meta.url), "utf8")
    .replace("import.meta.env.APP_DEBUG", "false");
  const compiled = ts.transpileModule('const localStorage = { getItem: () => "true" };\n' + source,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const { logTreeSnapshot } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  const entries = [];
  t.mock.method(console, "debug", (...args) => entries.push(args));
  const parent = { id: "date:1217", isOpen: false };
  const row = {
    querySelector: () => ({ dataset: { treePath: "other/README.md" } }),
    textContent: "README.md", getAttribute: () => "false",
  };
  const tree = {
    props: {}, openState: { [parent.id]: false },
    listEl: { current: { closest: () => ({ querySelectorAll: () => [row] }) } },
    visibleNodes: [{ id: "date:1217/README.md", data: { id: "1217/README.md", name: "README.md" }, parent, isOpen: false }],
  };
  logTreeSnapshot("commit", tree, "project", "logical", { date: true });
  const [prefix, entry] = entries[0];
  assert.equal(prefix, "[tree-diagnostics]");
  assert.deepEqual(entry.savedOpen, ["date"]);
  assert.equal(entry.actualOpen[parent.id], false);
  assert.equal(entry.visible[0].parentOpen, false);
  assert.equal(entry.visible[0].path, "1217/README.md");
  assert.equal(entry.rendered[0].path, "other/README.md");
  tree.openState[parent.id] = true;
  assert.equal(entry.actualOpen[parent.id], false, "logs retain the state at the time of the event");
});
