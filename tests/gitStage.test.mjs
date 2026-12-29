import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/git/GitPanel.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("GitPanel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let stageSource;
const statsSource = [];
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "stageMany") {
    stageSource = `const stageMany = ${node.initializer.arguments[0].getText(ast)};`;
  }
  if (ts.isVariableDeclaration(node) && ["LINE_STATS_FILE_LIMIT", "skipLineStats", "selectedCount"].includes(node.name.getText(ast))) {
    statsSource.push(`const ${node.getText(ast)};`);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.getText(ast).includes("gitApi.stagedStats")) {
    statsSource.push(node.getText(ast));
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(stageSource);
const compiled = ts.transpileModule(`${stageSource}\nreturn stageMany;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

test("line stats skip more than 1000 changes even with one file staged and resume at 1000", async () => {
  const run = new Function("files", "statsQueue", "gitApi", "setStats", `
    const useEffect = effect => effect(), pending = new Set(), root = "repo", stats = undefined;
    const useMemo = calculate => calculate(), selection = { checked: file => file.staged }, statusUpdatedAt = new Date();
    ${statsSource.join("\n")}
  `);
  const queue = { current: Promise.resolve() };
  const calls = [];
  const api = { stagedStats: async root => calls.push(root) };
  for (const count of [14914, 1001, 1000]) {
    run(Array.from({ length: count }, (_, i) => ({ staged: i === 0 })), queue, api, () => {});
    await queue.current;
    assert.equal(calls.length, count === 1000 ? 1 : 0);
  }
});

test("bulk selection uses one request, skips conflicts, saves first, and refreshes even after failure", async () => {
  for (const fail of [false, true]) {
    const calls = [];
    const errors = [];
    const pendingRef = { current: new Map() };
    const queue = { current: Promise.resolve() };
    const values = {
      locked: { current: false }, pendingRef, queue, mounted: { current: true }, root: "repo",
      batch: { current: null }, setWriting: () => {},
      setPending: () => {}, setError: value => errors.push(value),
      flushPendingWrites: async () => { calls.push("save"); },
      gitApi: { stageMany: async (_root, paths, staged) => {
        calls.push([paths.length, staged]);
        if (fail) throw new Error("stage failed");
      } },
      refreshStatus: async () => { calls.push("refresh"); },
    };
    const stage = new Function(...Object.keys(values), compiled)(...Object.values(values));
    stage([
      ...Array.from({ length: 10000 }, (_, index) => ({ path: `${index}.md`, staged: false, conflict: false })),
      { path: "conflict", conflict: true, staged: false },
      { path: "already-staged", conflict: false, staged: true },
    ], true);
    assert.equal(pendingRef.current.size, 10000);
    await queue.current;
    assert.deepEqual(calls, ["save", [10000, true], "refresh"]);
    assert.equal(pendingRef.current.size, 0);
    assert.equal(errors.at(-1), fail ? "Error: stage failed" : "");
  }
});

test("rapid changes use one mixed write and discard cancelled toggles", async () => {
  const calls = [];
  const queue = { current: Promise.resolve() };
  const values = {
    locked: { current: false }, pendingRef: { current: new Map() }, queue,
    batch: { current: null }, mounted: { current: true }, root: "repo",
    setPending() {}, setWriting() {}, setError() {},
    flushPendingWrites: async () => calls.push("save"),
    gitApi: { stageMany: async (...args) => calls.push(args) },
    refreshStatus: async () => calls.push("refresh"),
  };
  const stage = new Function(...Object.keys(values), compiled)(...Object.values(values));
  const a = { path: "a", staged: false };
  stage([a], true);
  stage([a], false);
  await queue.current;
  assert.deepEqual(calls, []);
  stage([a], true);
  stage([{ path: "b", staged: true }], false);
  stage([{ path: "c", staged: false }], true);
  stage([a], false);
  await queue.current;
  assert.deepEqual(calls, ["save", ["repo", ["c"], true, ["b"]], "refresh"]);
  assert.equal(values.pendingRef.current.size, 0);
});
