import test from "node:test";
import assert from "node:assert/strict";
import { moduleUrl, assetsUrl } from "./helpers/loadSource.mjs";

const calls = [];
let failure;
globalThis.__markdownLinkTest = {
  openWorkspaceFile: async (...args) => { calls.push(["internal", ...args]); if (failure) throw failure; return true; },
  openPath: async path => calls.push(["system", path]),
  invoke: async () => false,
};
const runtime = "data:text/javascript,export const { openWorkspaceFile, openPath, invoke } = globalThis.__markdownLinkTest;";
const { resolveMarkdownFileLink: resolve, openMarkdownFileLink: open } = await import(moduleUrl("features/markdown/utils/markdownFileLink.ts", {
  "../../../utils/assets": assetsUrl, "../../workspace/utils/workspaceFile": runtime,
  "../../../utils/paths": moduleUrl("utils/paths.ts"),
  "@tauri-apps/plugin-opener": runtime, "@tauri-apps/api/core": runtime,
}));

test("local links resolve dot segments, encoded filenames and fragments separately", () => {
  assert.deepEqual(resolve("C:\\项目\\notes\\readme.md", "../docs/开发%20指南.md#开始"), { path: "C:/项目/docs/开发 指南.md", fragment: "开始" });
  assert.equal(resolve("C:/docs/a#b.md", "./a%23b.md").path, "C:/docs/a#b.md");
  assert.equal(resolve("//server/share/readme.md", "./image.png").path, "//server/share/image.png");
  assert.equal(resolve("/home/docs/readme.md", "../video.mp4").path, "/home/video.mp4");
  assert.equal(resolve("C:/docs/readme.md", "file:///C:/other/a.md").path, "C:/other/a.md");
  assert.throws(() => resolve("C:/docs/readme.md", "javascript:alert(1)"));
});

test("rewritten Windows links open across drives and network shares", () => {
  assert.deepEqual(resolve("D:/archive/readme.md", "C%3A/docs/a%20b.md#标题"), {
    path: "C:/docs/a b.md", fragment: "标题",
  });
  assert.equal(resolve("D:/archive/readme.md", "%2F%2Fserver/share/docs/a.md").path, "//server/share/docs/a.md");
  assert.equal(resolve("//server/share/readme.md", "C%3A/docs/a.md").path, "C:/docs/a.md");
  assert.equal(resolve("\\\\?\\UNC\\server\\share\\readme.md", "./a.md").path, "//server/share/a.md");
});

test("text and media open internally in the requested pane; only unsupported content falls back", async () => {
  for (const path of ["C:/a.md", "C:/a.png", "C:/a.mp4", "C:/a.pdf"]) {
    calls.length = 0;
    await open(path, "right");
    assert.deepEqual(calls, [["internal", path, { pane: "right" }]]);
  }
  calls.length = 0;
  await open("C:/a.zip", "left");
  assert.deepEqual(calls, [["system", "C:/a.zip"]]);
  calls.length = 0;
  failure = "二进制文件不支持文本编辑";
  await open("C:/a.unknown", "left");
  assert.equal(calls.at(-1)[0], "system");
  calls.length = 0;
  failure = "Access denied";
  await assert.rejects(open("C:/a.md", "left"), reason => reason === failure);
  assert.equal(calls.length, 1);
  failure = undefined;
});
