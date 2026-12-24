import test from "node:test";
import assert from "node:assert/strict";
import { create } from "zustand";
import { moduleUrl, pathsUrl, assetsUrl, mediaPlaybackRequestUrl } from "./helpers/loadSource.mjs";

const opened = [];
const openedBySystem = [];
let read = async () => "disk";
let flush = () => {};
const store = create(() => ({}));
globalThis.__workspaceFileTest = {
  useWorkspaceStore: store, fsApi: { readEditableFileSnapshot: async path => ({ content: await read(path), version: "disk-version" }) }, flushEditorContent: () => flush(),
  openPath: async path => { openedBySystem.push(path); },
};
const runtime = "data:text/javascript,export const { useWorkspaceStore, fsApi, flushEditorContent, openPath } = globalThis.__workspaceFileTest;";
const { openWorkspaceFile: open, openTreeFile } = await import(moduleUrl("features/workspace/utils/workspaceFile.ts", {
  "../../../utils/api": runtime, "../../../utils/assets": assetsUrl, "../../../utils/paths": pathsUrl,
  "@tauri-apps/plugin-opener": runtime,
  "./remote": moduleUrl("features/workspace/utils/remote.ts", { "@tauri-apps/api/core": "data:text/javascript,export const invoke = () => {};" }),
  "@/stores/workspaceStore": runtime,
  "@/stores/mediaPlaybackRequest": mediaPlaybackRequestUrl,
}));

function reset() {
  opened.length = 0;
  openedBySystem.length = 0;
  read = async () => "disk";
  flush = () => {};
  store.setState({ rootPath: "C:/project", focusedPane: "left", leftTabs: [], rightTabs: [], openTab: (tab, options) => opened.push({ tab, options }) }, true);
}

test("tree opens unsupported local binaries with the system and routes supported files to the editor", async () => {
  reset();
  await openTreeFile("C:/project/archive.zip", "Archive", false);
  await openTreeFile("C:/project/note.md", "Note", false);
  await assert.rejects(openTreeFile("sftp://one/archive.zip", "Remote", false));
  await assert.rejects(openTreeFile("android://phone/sdcard/archive.zip", "Device", false));
  assert.deepEqual(openedBySystem, ["C:/project/archive.zip"]);
  assert.deepEqual(opened.map(({ tab }) => tab.title), ["Note"]);
});

test("opening reuses buffered content across panes and ignores revision tabs", async () => {
  reset();
  read = () => { throw new Error("unexpected read"); };
  store.setState({ leftTabs: [{ id: "history", path: "C:/project/A.md", content: "history", revision: "abc" }],
    rightTabs: [{ id: "existing", path: "c:/PROJECT/a.md", content: "unsaved", isDirty: true, markdownMode: "source" }] });
  assert.equal(await open("C:\\project\\A.md"), true);
  assert.equal(opened[0].tab.id, "existing");
  assert.equal(opened[0].tab.content, "unsaved");
  assert.equal(opened[0].tab.isDirty, true);
  assert.equal(opened[0].options.pane, "left");
});

test("opening an extended Windows alias preserves the existing unsaved buffer", async () => {
  reset();
  read = () => { throw new Error("unexpected read"); };
  store.setState({ leftTabs: [{ id: "existing", path: "C:/project/a.md", content: "unsaved", isDirty: true }] });
  assert.equal(await open(String.raw`\\?\C:\project\a.md`), true);
  assert.equal(opened[0].tab.id, "existing");
  assert.equal(opened[0].tab.path, "C:/project/a.md");
  assert.equal(opened[0].tab.content, "unsaved");
  assert.ok(opened[0].tab.isDirty);
});

test("previews skip text reads, SVG remains editable, remote and unsupported binaries reject", async () => {
  reset();
  const reads = [];
  read = async path => { reads.push(path); return "<svg/>"; };
  for (const path of ["image.avif", "document.pdf", "movie.mp4"]) await open(path);
  assert.equal(reads.length, 0);
  await open("image.svg");
  assert.equal(opened.at(-1).tab.content, "<svg/>");
  await open("sftp://one/image.svg", { pane: "right" });
  assert.equal(opened.at(-1).tab.path, "sftp://one/image.svg");
  assert.equal(opened.at(-1).tab.content, "<svg/>");
  assert.equal(opened.at(-1).options.pane, "right");
  await assert.rejects(open("sftp://one/document.pdf"));
  await assert.rejects(open("sftp://one/image.png"));
  await assert.rejects(open("archive.zip"));
  await open("sftp://one/note.md");
  assert.deepEqual(reads, ["image.svg", "sftp://one/image.svg", "sftp://one/note.md"]);
});

test("pending opens cannot cross project switches, even when returning to the original project", async () => {
  reset();
  let finish;
  read = () => new Promise(resolve => { finish = resolve; });
  const pending = open("a.md");
  store.setState({ rootPath: "other" });
  store.setState({ rootPath: "C:/project" });
  finish("old project");
  assert.equal(await pending, false);
  assert.equal(opened.length, 0);
});

test("opening flushes editor buffers and preserves edits made while a disk read is pending", async () => {
  reset();
  let flushed = false;
  flush = () => { flushed = true; };
  let finish;
  read = () => new Promise(resolve => { finish = resolve; });
  const pending = open("a.md");
  assert.ok(flushed);
  store.setState({ leftTabs: [{ id: "a", path: "a.md", content: "new edit", isDirty: true }] });
  finish("old disk");
  await pending;
  assert.equal(opened[0].tab.content, "new edit");
  assert.ok(opened[0].tab.isDirty);
});

test("caller cancellation prevents opening after a pending read", async () => {
  reset();
  let alive = true;
  read = async () => { alive = false; return "disk"; };
  assert.equal(await open("a.md", { isCurrent: () => alive }), false);
  assert.equal(opened.length, 0);
});
