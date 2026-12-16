import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createStore } from "zustand/vanilla";

const source = readFileSync(new URL("../src/components/chat/useChatSettings.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("split chats merge edits and drain pending deletions before send and close", async () => {
  const writes = [];
  let reads = 0;
  let close;
  const modules = {
    react: { useEffect: effect => effect(), useState: value => [value] },
    zustand: { create: initialize => {
      const store = createStore(initialize);
      return Object.assign(() => store.getState(), store);
    } },
    "@/utils/useSettingsAutosave": { registerSettingsFlusher: flush => { close = flush; } },
    "@/utils/api": { chatApi: {
      async readSettings() {
        reads++;
        return {
          text: { activeId: "text", profiles: [{ id: "text", api: "url", model: "old" }] },
          image: { activeId: "codex", profiles: [{ id: "image", api: "url" }] },
          imageDefaults: { id: "codex" },
        };
      },
      saveSettings(data) {
        return new Promise(resolve => writes.push({ data, resolve }));
      },
    } },
  };
  const exports = {};
  new Function("require", "exports", "window", code)(name => modules[name], exports, globalThis);
  const pane = (mode = "text") => exports.useChatSettings(mode, false);
  pane();
  pane("image");
  await close();
  assert.equal(reads, 1);
  const left = pane();
  const right = pane();
  left.update({ name: "shared" });
  right.update({ model: "new" });
  pane("image").changeGroup("image");
  assert.equal(pane().profile.name, "shared");
  assert.equal(pane().profile.model, "new");
  assert.equal(writes.length, 0);
  const sending = right.save.flush();
  left.remove();
  right.update({ model: "stale" });
  assert.equal(pane().group.activeId, "codex");
  assert.equal(pane().group.profiles.length, 0);
  const closing = close();
  assert.equal(writes.length, 1);
  writes[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 2);
  assert.equal(writes[1].data.image.activeId, "image");
  assert.equal(writes[1].data.text.profiles.length, 0);
  writes[1].resolve();
  await Promise.all([sending, closing]);
});
