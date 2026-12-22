import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function setup() {
  const listeners = {};
  class Element {
    constructor(options = {}) { Object.assign(this, options); }
    closest(selector) {
      if (selector.includes("aria-hidden")) return this.hidden ? this : null;
      if (selector.startsWith(".cm-editor")) return this.editor || this.dialogAction ? this : null;
      if (selector.includes('[role="tree"]')) return this.treeContainer ?? (this.tree ? this : null);
      if (selector === "[data-dialog-focus]" || selector === "[data-dialog-focus], [data-dialog-focus] button") {
        return this.dialogAction ? this : null;
      }
      if (selector.startsWith("input, textarea")) return this;
      return null;
    }
    matches(selector) {
      if (selector === ":disabled") return !!this.disabled;
      if (selector === '[data-allow-text-selection]') return !!this.textSelection;
      if (selector === '[data-allow-keyboard-focus][tabindex="0"]') return !!this.keyboardFocus;
      if (selector === "[data-dialog-focus], [data-dialog-focus] button") return !!this.dialogAction;
      if (selector === "select") return !!(this.select || this.nativeSelect);
      if (selector.includes("data-android-mirror-input")) return !!this.android;
      if (selector.includes('[role="tree"]')) return !!this.tree;
      return !!(this.tree || this.treeContainer);
    }
    getClientRects() { return this.hidden ? [] : [{}]; }
    focus() { document.activeElement = this; }
    blur() { this.blurred = true; document.activeElement = null; }
  }
  class HTMLInputElement extends Element {}
  class HTMLTextAreaElement extends Element {}
  const document = {
    activeElement: null,
    fields: [],
    querySelectorAll() { return this.fields; },
    addEventListener(type, callback) { listeners[type] = callback; },
  };
  const context = {
    Element, HTMLElement: Element, HTMLInputElement, HTMLTextAreaElement, document,
    window: { addEventListener(type, callback) { listeners[type] = callback; } },
    exports: {},
  };
  const source = readFileSync(new URL("../src/utils/focusPolicy.ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  context.exports.installFocusPolicy();
  const dispatch = (type, target, options = {}) => {
    const event = {
      target, ...options,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    listeners[type](event);
    return event;
  };
  return { Element, HTMLInputElement, HTMLTextAreaElement, document, dispatch };
}

test("controls cannot take mouse or script focus while input surfaces remain usable", () => {
  const { Element, HTMLInputElement, HTMLTextAreaElement, document, dispatch } = setup();
  const input = new HTMLInputElement({ type: "text" });
  for (const control of [new Element(), new HTMLInputElement({ type: "checkbox" })]) {
    input.focus();
    assert.equal(dispatch("mousedown", control).defaultPrevented, true);
    assert.equal(document.activeElement, input, "toolbar clicks preserve text input focus");
    control.focus();
    assert.equal(dispatch("focus", control).stopped, true);
    assert.equal(control.blurred, true);
  }
  const range = new HTMLInputElement({ type: "range" });
  assert.equal(dispatch("mousedown", range).defaultPrevented, undefined);
  range.focus();
  assert.equal(dispatch("focus", range).stopped, undefined);
  assert.equal(document.activeElement, range);
  for (const field of [input, new HTMLTextAreaElement(),
    new Element({ isContentEditable: true }), new Element({ android: true })]) {
    assert.equal(dispatch("mousedown", field).defaultPrevented, undefined);
    field.focus();
    assert.equal(dispatch("focus", field).stopped, undefined);
    assert.equal(document.activeElement, field);
  }
});

test("response text surfaces preserve native selection and focus without adding Tab stops", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const input = new HTMLInputElement({ type: "text" });
  const response = new Element({ textSelection: true });
  assert.equal(dispatch("mousedown", response).defaultPrevented, undefined);
  response.focus();
  assert.equal(dispatch("focus", response).stopped, undefined);
  assert.equal(document.activeElement, response);
  document.fields = [response, input];
  dispatch("keydown", response, { key: "Tab" });
  assert.equal(document.activeElement, input);
});

test("confirmation actions keep focus and let the dialog handle Tab", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const action = new Element({ dialogAction: true });
  document.fields = [new HTMLInputElement({ type: "text" })];
  action.focus();
  assert.equal(dispatch("focus", action).stopped, undefined);
  assert.equal(dispatch("keydown", action, { key: "Tab" }).defaultPrevented, undefined);
  assert.equal(dispatch("keydown", action, { key: "Tab", shiftKey: true }).defaultPrevented, undefined);
  assert.equal(document.activeElement, action);
});

test("Tab cycles through visible enabled text fields and preserves editor Tab handling", () => {
  const { Element, HTMLInputElement, HTMLTextAreaElement, document, dispatch } = setup();
  const first = new HTMLInputElement({ type: "search" });
  const last = new HTMLTextAreaElement();
  document.fields = [first, new HTMLInputElement({ type: "checkbox" }),
    new HTMLInputElement({ type: "text", disabled: true }),
    new HTMLInputElement({ type: "text", hidden: true }), last];
  dispatch("keydown", new Element(), { key: "Tab" });
  assert.equal(document.activeElement, first);
  dispatch("keydown", first, { key: "Tab" });
  assert.equal(document.activeElement, last);
  dispatch("keydown", last, { key: "Tab" });
  assert.equal(document.activeElement, first);
  dispatch("keydown", first, { key: "Tab", shiftKey: true });
  assert.equal(document.activeElement, last);
  assert.equal(dispatch("keydown", new Element({ editor: true }), { key: "Tab" }).defaultPrevented, undefined);
  document.fields = [];
  assert.equal(dispatch("keydown", new Element(), { key: "Tab" }).defaultPrevented, true);
});

test("column resize handles can receive focus and participate in Tab navigation", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const input = new HTMLInputElement({ type: "text" });
  const handle = new Element({ keyboardFocus: true });
  document.fields = [input, handle];
  input.focus();
  dispatch("keydown", input, { key: "Tab" });
  assert.equal(document.activeElement, handle);
  assert.equal(dispatch("focus", handle).stopped, undefined);
  dispatch("keydown", handle, { key: "Tab" });
  assert.equal(document.activeElement, input);
});

test("the microphone menu opens with the mouse and can be reached with Tab", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const input = new HTMLInputElement({ type: "text" });
  const microphone = new Element({ nativeSelect: true });
  document.fields = [input, microphone];

  input.focus();
  assert.equal(dispatch("mousedown", microphone).defaultPrevented, undefined);
  dispatch("keydown", input, { key: "Tab" });
  assert.equal(document.activeElement, microphone);
  assert.equal(dispatch("focus", microphone).stopped, undefined);
  dispatch("keydown", microphone, { key: "Tab", shiftKey: true });
  assert.equal(document.activeElement, input);

  microphone.disabled = true;
  dispatch("keydown", input, { key: "Tab" });
  assert.equal(document.activeElement, input);
});

test("unmarked native selects retain mouse and script focus and participate in keyboard navigation", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const input = new HTMLInputElement({ type: "text" });
  const codex = new Element({ select: true });
  const language = new Element({ select: true });
  const disabled = new Element({ select: true, disabled: true });
  const hidden = new Element({ select: true, hidden: true });
  document.fields = [input, codex, disabled, hidden, language];

  for (const select of [codex, language]) {
    input.focus();
    assert.equal(dispatch("mousedown", select).defaultPrevented, undefined);
    select.focus();
    assert.equal(dispatch("focus", select).stopped, undefined);
    assert.equal(document.activeElement, select);
    assert.equal(select.blurred, undefined);
    for (const key of ["ArrowDown", "ArrowUp", "Enter", " "]) {
      assert.equal(dispatch("keydown", select, { key }).defaultPrevented, undefined);
    }
  }

  input.focus();
  dispatch("keydown", input, { key: "Tab" });
  assert.equal(document.activeElement, codex);
  dispatch("keydown", codex, { key: "Tab" });
  assert.equal(document.activeElement, language, "disabled and hidden selects are skipped");
  dispatch("keydown", language, { key: "Tab", shiftKey: true });
  assert.equal(document.activeElement, codex);
  dispatch("keydown", codex, { key: "Tab", shiftKey: true });
  assert.equal(document.activeElement, input);
});

test("file tree rows can receive focus and the tree is a single Tab stop", () => {
  const { Element, HTMLInputElement, document, dispatch } = setup();
  const before = new HTMLInputElement({ type: "text" });
  const after = new HTMLInputElement({ type: "text" });
  const tree = new Element({ tree: true });
  const row = new Element({ treeContainer: tree });
  document.fields = [before, tree, row, after];

  before.focus();
  dispatch("keydown", before, { key: "Tab" });
  assert.equal(document.activeElement, tree);
  for (const element of [tree, row]) {
    assert.equal(dispatch("mousedown", element).defaultPrevented, undefined);
    element.focus();
    dispatch("focus", element);
    assert.equal(document.activeElement, element);
  }
  dispatch("keydown", row, { key: "Tab" });
  assert.equal(document.activeElement, after);
  row.focus();
  dispatch("keydown", row, { key: "Tab", shiftKey: true });
  assert.equal(document.activeElement, before);
});
