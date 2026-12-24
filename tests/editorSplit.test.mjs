import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

function compile(file, name, dependencies) {
  const source = readFileSync(new URL(`../src/components/editor/${file}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source.replace(/^import .*;\r?\n/gm, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
  }).outputText;
  return new Function("exports", ...Object.keys(dependencies), `${code}\nreturn ${name};`)({}, ...Object.values(dependencies));
}

function mount(initial = 50, git = false) {
  let position = initial;
  let resizing = false;
  const ref = { current: { getBoundingClientRect: () => ({ left: 100, width: 1004 }) } };
  const change = value => { position = typeof value === "function" ? value(position) : value; };
  const hook = compile("shared/useEditorSplit.tsx", "useEditorSplit", {
    React: { createElement: (type, props) => ({ type, props }) },
    useRef: () => ref,
    useState: () => [resizing, value => { resizing = value; }],
  });
  const store = selector => selector({ gitDiffSplitRatio: position, setGitDiffSplitRatio: change });
  store.getState = () => ({ gitDiffSplitRatio: position });
  const render = git ? compile("git/useDiffSplit.tsx", "useDiffSplit", { useLayoutStore: store, useEditorSplit: hook })
    : () => hook({ position, onChange: change, label: "split" });
  let captured = false;
  let focused = false;
  const target = {
    focus() { focused = true; },
    setPointerCapture() { captured = true; },
    releasePointerCapture() { captured = false; },
    hasPointerCapture() { return captured; },
  };
  const event = (extra = {}) => ({ button: 0, pointerId: 1, currentTarget: target, preventDefault() {}, ...extra });
  return { render, event, ref, get position() { return position; }, get captured() { return captured; }, get focused() { return focused; } };
}

for (const git of [false, true]) {
  test(`split pointer lifecycle and bounds, git=${git}`, () => {
    const env = mount(50, git);
    const handle = env.render().splitHandle.props;
    handle.onPointerMove(env.event({ clientX: 402 }));
    assert.equal(env.position, 50);
    handle.onPointerDown(env.event({ button: 2 }));
    assert.equal(env.captured, false);
    handle.onPointerDown(env.event());
    assert.equal(env.captured, true);
    assert.equal(env.focused, true);
    const dragging = env.render();
    assert.equal((git ? dragging.splitStyle : dragging.containerStyle).userSelect, "none");
    handle.onPointerMove(env.event({ clientX: 402 }));
    assert.equal(env.position, 30);
    handle.onPointerMove(env.event({ clientX: -100 }));
    assert.equal(env.position, 20);
    handle.onPointerMove(env.event({ clientX: 2000 }));
    assert.equal(env.position, 80);
    env.ref.current = { getBoundingClientRect: () => ({ left: 0, width: 4 }) };
    handle.onPointerMove(env.event({ clientX: 0 }));
    assert.equal(env.position, 80);
    handle.onPointerUp(env.event());
    assert.equal(env.captured, false);
    assert.equal((git ? env.render().splitStyle : env.render().containerStyle)?.userSelect, undefined);
    for (const end of ["onPointerCancel", "onLostPointerCapture"]) {
      handle.onPointerDown(env.event());
      handle[end](env.event());
      assert.equal((git ? env.render().splitStyle : env.render().containerStyle)?.userSelect, undefined);
    }
  });

  test(`split keyboard repeats, reset and accessibility, git=${git}`, () => {
    const env = mount(50, git);
    const handle = env.render().splitHandle.props;
    handle.onKeyDown(env.event({ key: "ArrowRight" }));
    handle.onKeyDown(env.event({ key: "ArrowRight", shiftKey: true }));
    assert.equal(env.position, 54);
    handle.onKeyDown(env.event({ key: "ArrowLeft" }));
    assert.equal(env.position, 52);
    handle.onKeyDown(env.event({ key: "Home" }));
    handle.onKeyDown(env.event({ key: "ArrowLeft" }));
    assert.equal(env.position, 20);
    handle.onKeyDown(env.event({ key: "End" }));
    handle.onKeyDown(env.event({ key: "ArrowRight" }));
    assert.equal(env.position, 80);
    handle.onKeyDown(env.event({ key: "Enter", preventDefault() { assert.fail("unrelated key"); } }));
    handle.onDoubleClick();
    assert.equal(env.position, 50);
    assert.equal(handle["aria-valuemin"], 20);
    assert.equal(handle["aria-valuemax"], 80);
    assert.equal(env.render().splitHandle.props["aria-valuenow"], 50);
    const restored = mount(15, git).render();
    assert.equal(restored.splitHandle.props["aria-valuenow"], 20);
    if (git) assert.equal(restored.splitStyle["--diff-left-width"], "calc((100% - 4px) * 0.2 + 2px)");
    else assert.equal(restored.sourceStyle.width, "calc((100% - 4px) * 0.2)");
  });
}
