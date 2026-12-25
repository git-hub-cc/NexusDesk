import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const comparisonSource = readFileSync(new URL("../src/components/editor/git/GitComparison.tsx", import.meta.url), "utf8");
const comparisonCode = ts.transpileModule(comparisonSource.replace(/^import .*;$/gm, "").replace("export function", "function"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const editorSource = readFileSync(new URL("../src/components/editor/git/EditableGitDiff.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("EditableGitDiff.tsx", editorSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let initialization;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "init") {
    const statements = node.initializer.body.statements;
    const end = statements.findIndex(statement => ts.isVariableStatement(statement)
      && statement.declarationList.declarations.some(declaration => declaration.name.getText(ast) === "refresh"));
    initialization = statements.slice(0, end).map(statement => statement.getText(ast)).join("\n");
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(initialization);

function render(tab, gitApi = {}) {
  const updates = [];
  const listeners = new Map();
  const state = { leftTabs: [tab], rightTabs: [] };
  const dependencies = {
    gitApi,
    window: { addEventListener: (name, listener) => listeners.set(name, listener) },
    useCallback: callback => callback,
    useEffect: effect => effect(),
    isSnapshot: false,
    React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    useRef: value => ({ current: value }), useState: value => [typeof value === "function" ? value() : value, () => {}],
    EditableGitDiff: "editable", GitDiffEditor: "readonly",
    useWorkspaceStore: { setState(update) { Object.assign(state, update(state)); } },
  };
  const component = new Function(...Object.keys(dependencies), `${comparisonCode}\nreturn GitComparison;`)(...Object.values(dependencies));
  const tree = component({ tab, pane: "left", onChange: text => updates.push(text) });
  return { props: tree.children[0].props, state, updates, listeners };
}

test("local comparisons refresh on commit and retain dirty edits", async () => {
  const tab = { id: "diff", path: "note.md", diffContext: { root: "/project", path: "note.md" }, diff: "old patch" };
  const { state, listeners } = render(tab, { async diff(root, path, mode) {
    assert.equal(mode, "local");
    return "";
  } });
  await listeners.get("git-comparison-refresh")(new CustomEvent("git-comparison-refresh", { detail: "/project" }));
  assert.equal(state.leftTabs[0].diff, "");
  const dirty = render({ ...tab, isDirty: true, content: "pending" });
  await dirty.listeners.get("git-comparison-refresh")(new CustomEvent("git-comparison-refresh", { detail: "/project" }));
  assert.equal(dirty.state.leftTabs[0].diff, "old patch");
  assert.equal(dirty.state.leftTabs[0].content, "pending");
});

async function initialize(props, disk) {
  const reads = [];
  const dependencies = {
    ...props, contents: undefined, disposed: false,
    loadSnapshot: async () => { reads.push([props.path, props.initialContent !== undefined]); return { ...disk, left: disk.left ?? disk.content }; },
    fsApi: { async readFileSnapshot(...args) { reads.push(args); return disk; } },
  };
  const code = ts.transpile(`return (async () => { ${initialization}\nreturn { left, right }; })();`, {
    target: ts.ScriptTarget.ES2022,
  });
  const result = await new Function(...Object.keys(dependencies), code)(...Object.values(dependencies));
  return { ...result, reads };
}

test("opening a conflict diff preserves edits, including an empty document, and its version baseline", async () => {
  for (const content of ["retained edit\n", ""]) {
    const tab = { id: "diff", path: "note.md", title: "note", diff: "@@ -1 +1 @@\n-base\n+disk\n",
      content, isDirty: true, saveError: "FILE_CONFLICT: external edit", diskVersion: "original-version" };
    const { props, state, updates } = render(tab);
    const loaded = await initialize(props, { content: "disk\n", left: "base\n", version: "external-version" });
    assert.equal(loaded.right, content);
    assert.equal(loaded.left, "base\n");
    assert.equal(state.leftTabs[0].diskVersion, "original-version");
    assert.equal(state.leftTabs[0].content, content);
    props.onChange(`${loaded.right}continued`);
    assert.deepEqual(updates, [`${content}continued`]);
    assert.deepEqual(loaded.reads, [["note.md", true]]);
  }
});

test("clean diffs load current disk contents and establish the disk version", async () => {
  const tab = { id: "diff", path: "note.md", title: "note", diff: "", content: "stale" };
  const { props, state } = render(tab);
  const loaded = await initialize(props, { content: "current", version: "disk-version" });
  assert.equal(loaded.right, "current");
  assert.equal(state.leftTabs[0].content, "current");
  assert.equal(state.leftTabs[0].diskVersion, "disk-version");
  assert.deepEqual(loaded.reads, [["note.md", false]]);
});

test("a deleted disk file still displays retained conflict edits", async () => {
  const tab = { id: "diff", path: "deleted.md", title: "deleted", diff: "", content: "retained",
    isDirty: true, saveError: "FILE_CONFLICT: deleted", diskVersion: "original-version" };
  const { props, state } = render(tab);
  const loaded = await initialize(props, { content: "", version: "missing" });
  assert.equal(loaded.right, "retained");
  assert.equal(state.leftTabs[0].diskVersion, "original-version");
  assert.deepEqual(loaded.reads, [["deleted.md", true]]);
});
