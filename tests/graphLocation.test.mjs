import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../src/components/relations/GraphView.tsx", import.meta.url), "utf8");
const start = source.indexOf("  useEffect(() => {\n    if (!active)");
const end = source.indexOf("  useEffect(() => {", start + 1);

function harness() {
  const location = { path: "C:/Repo/Guide.tree", line: 7, pane: "left" };
  const context = {
    active: false, locateSignal: 1, graphLocation: location,
    handledLocateSignal: { current: 0 }, handledGraphLocation: { current: null },
    categories: [{ name: "Docs", files: [location.path] }],
    selectionAnchor: { current: null },
    useEffect: effect => effect(),
    useWorkspaceStore: { getState: () => context.state },
    state: { locateSidebarMode: null, focusedPane: "left", leftTabs: [] },
    findGraphFile: (category, path) => category.files.find(file => file === path),
    fileId: (category, path) => JSON.stringify([category, path]),
    resetSpeedSearch() {}, setSearchSelected() {},
    selectOnlyFile: id => { context.selected = id; },
    setLocatedFile: value => { context.located = value; },
    setExpandedCategories: update => update(new Set()),
    containerRef: { current: null },
  };
  return { context, run: () => vm.runInNewContext(source.slice(start, end), context) };
}

test("a pending graph line jump survives a physical locate before opening the graph", () => {
  const { context, run } = harness();
  run();
  context.state.locateSidebarMode = "physical";
  context.locateSignal++;
  run();
  context.active = true;
  run();
  assert.equal(context.located.location, context.graphLocation);
  assert.equal(context.handledGraphLocation.current, context.graphLocation);
});

test("a handled graph jump is not replayed by a physical locate", () => {
  const { context, run } = harness();
  context.active = true;
  run();
  context.selected = undefined;
  context.state.locateSidebarMode = "physical";
  context.locateSignal++;
  run();
  assert.equal(context.selected, undefined);
});
