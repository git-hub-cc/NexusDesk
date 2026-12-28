import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { moduleUrl } from "./helpers/loadSource.mjs";

const { trackCodexReplayViewport } = await import(moduleUrl("features/terminal/utils/codexReplayViewport.ts"));
const beginReplay = "\x1b[?2026h\x1b[H\x1b[3J\x1b[2J\x1b[H";
const endReplay = "\x1b[?2026l";
const history = Array.from({ length: 140 }, (_, index) => "Entry " + index + " begins here with unique history content");
const encode = rows => rows.join("\r\n") + "\r\n";
const write = (terminal, data) => new Promise(resolve => terminal.write(data, resolve));
const firstVisibleText = terminal => terminal.buffer.active.getLine(terminal.buffer.active.viewportY).translateToString(true);

test("a split Codex replay preserves the first visible content after rewrapping", async () => {
  const terminal = new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const replay = trackCodexReplayViewport(terminal, () => terminal.buffer.active.viewportY);
  try {
    await write(terminal, encode(history));
    terminal.scrollToLine(60);
    assert.equal(firstVisibleText(terminal), history[60]);
    const rewrapped = history.flatMap(row => [row.slice(0, 20), row.slice(20)]);
    await write(terminal, beginReplay);
    await write(terminal, encode(rewrapped.slice(0, 165)));
    assert.notEqual(firstVisibleText(terminal), history[60].slice(0, 20));
    await write(terminal, encode(rewrapped.slice(165)) + endReplay);
    assert.equal(firstVisibleText(terminal), history[60].slice(0, 20));
  } finally {
    replay.dispose();
    terminal.dispose();
  }
});

test("Codex replay follows output at the bottom and respects manual scrolling and explicit clears", async () => {
  const terminal = new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const replay = trackCodexReplayViewport(terminal, () => terminal.buffer.active.viewportY);
  try {
    await write(terminal, encode(history));
    await write(terminal, beginReplay + encode(history) + endReplay);
    assert.equal(terminal.buffer.active.viewportY, terminal.buffer.active.baseY);

    terminal.scrollToLine(60);
    await write(terminal, beginReplay + encode(history));
    replay.cancel();
    terminal.scrollToLine(12);
    await write(terminal, endReplay);
    assert.equal(firstVisibleText(terminal), history[12]);

    await write(terminal, "\x1b[3J");
    assert.equal(terminal.buffer.active.baseY, 0);
    await write(terminal, encode(history));
    terminal.scrollToLine(40);
    await write(terminal, beginReplay + endReplay);
    assert.equal(terminal.buffer.active.baseY, 0);
    assert.equal(terminal.buffer.active.viewportY, 0);
  } finally {
    replay.dispose();
    terminal.dispose();
  }
});
