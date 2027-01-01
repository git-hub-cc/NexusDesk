import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/layout/CodexSettings.tsx", import.meta.url), "utf8");
const code = ts.transpile(source.replace(/^import .*;\r?$/gm, ""), {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
});
const settings = {
  activeProfileId: "a",
  profiles: [
    { id: "a", name: "A", model: "legacy", proxyUrl: "" },
    { id: "b", name: "B", model: "beta", models: ["beta"], proxyUrl: "" },
  ],
};

async function mount(draft = {}, saved = settings) {
  const states = [];
  let index, snapshot, loaded;
  const bindings = {
    React, SettingsPage: "section", window: new EventTarget(),
    settingsStorage: { getItem: () => null, setItem() {} },
    DEFAULT_BROWSER_MCP_PROMPT: "", AUTO_REVIEW_PROMPT_KEY: "prompt",
    resolveAutoReviewPrompt: () => "", useCodexBrowserMcp: () => [false], useCodexBrowserMcpPrompt: () => [""],
    isRecord: value => value !== null && typeof value === "object" && !Array.isArray(value),
    waitForSettingsSave: async () => {}, readSettingsDraft: () => draft,
    codexSettingsApi: { read: async () => saved },
    useSettingsAutosave(key, value, ready) {
      snapshot = value;
      loaded = ready;
      return {};
    },
    FormData: class {
      constructor(form) { this.get = name => form[name]; }
    },
    useState(initial) {
      const slot = index++;
      if (!(slot in states)) states[slot] = typeof initial === "function" ? initial() : initial;
      return [states[slot], next => { states[slot] = typeof next === "function" ? next(states[slot]) : next; }];
    },
    useEffect(effect) { if (mounting) effect(); },
  };
  let mounting = true;
  const render = new Function("exports", ...Object.keys(bindings), code + "\nreturn CodexSettings;")({}, ...Object.values(bindings));
  index = 0;
  render();
  mounting = false;
  await new Promise(resolve => setImmediate(resolve));
  return () => {
    index = 0;
    const nodes = [];
    const visit = child => {
      if (!React.isValidElement(child)) return;
      nodes.push(child);
      React.Children.forEach(child.props.children, visit);
    };
    visit(render());
    assert.equal(loaded, true);
    const [profile, model] = nodes.filter(node => node.type === "select");
    const form = nodes.find(node => node.type === "form");
    const remove = nodes.find(node => node.props.children === "删除当前模型");
    return {
      snapshot, remove: remove.props,
      options: React.Children.toArray(model.props.children).map(option => option.props.value),
      select: value => model.props.onChange({ target: { value } }),
      switchTo: value => profile.props.onChange({ target: { value } }),
      add: name => form.props.onSubmit({ preventDefault() {}, currentTarget: { model: name, reset() {} } }),
    };
  };
}

test("旧配置添加和切换模型时去重，重新加载后各配置组独立", async () => {
  const ui = await mount();
  assert.deepEqual(ui().options, ["", "legacy"]);
  ui().add("  ");
  assert.equal(ui().snapshot.model, "legacy");
  ui().add(" next ");
  ui().add("next");
  assert.equal(ui().snapshot.model, "next");
  assert.deepEqual(ui().snapshot.profiles[0].models, ["legacy", "next"]);
  ui().switchTo("b");
  assert.deepEqual(ui().options, ["", "beta"]);
  ui().switchTo("a");
  ui().select("legacy");
  const restored = await mount({}, JSON.parse(JSON.stringify(ui().snapshot)));
  assert.equal(restored().snapshot.model, "legacy");
  restored().remove.onClick();
  assert.equal(restored().snapshot.model, "next");
  restored().remove.onClick();
  assert.equal(restored().snapshot.model, "");
  assert.deepEqual(restored().options, [""]);
  assert.equal(restored().remove.disabled, true);
});

test("有效草稿恢复模型列表，空列表或非法模型回退到已保存配置", async () => {
  const profile = { ...settings.profiles[0], models: ["legacy", "draft"], model: "draft" };
  const ui = await mount({ profiles: [profile] });
  assert.equal(ui().snapshot.model, "draft");
  ui().select("");
  assert.equal(ui().snapshot.model, "");
  assert.deepEqual(ui().options, ["", "legacy", "draft"]);
  for (const profiles of [[], [{ ...profile, models: [123] }]]) {
    const fallback = await mount({ profiles, activeProfileId: "missing" });
    assert.equal(fallback().snapshot.model, "legacy");
    assert.equal(fallback().snapshot.activeProfileId, "a");
  }
});
