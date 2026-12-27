import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { moduleUrl } from "./helpers/loadSource.mjs";

const { Terminal } = xterm;
const { resizeWindowsShellPrompt } = await import(moduleUrl("features/terminal/utils/resizeWindowsShellPrompt.ts", {
  "./terminalHistory": moduleUrl("features/terminal/utils/terminalHistory.ts"),
}));
const write = (terminal, data) => new Promise(resolve => terminal.write(data, resolve));

function promptBeforeCursor(terminal) {
  const buffer = terminal.buffer.active;
  const end = buffer.baseY + buffer.cursorY;
  const lines = [];
  for (let row = end; row >= 0; row--) {
    const line = buffer.getLine(row);
    const lastCell = line.getCell(terminal.cols - 1);
    const wideWrap = row < end && lastCell.getChars() === "" && lastCell.getWidth() === 1 && buffer.getLine(row + 1).getCell(0).getWidth() === 2;
    const width = row === end ? buffer.cursorX : terminal.cols - Number(wideWrap);
    lines.unshift(line.translateToString(false, 0, width));
    if (!line.isWrapped) break;
  }
  return lines.join("");
}

test("ConPTY padding stays out of scrollback and the prompt and cursor survive width changes", async () => {
  const terminal = new Terminal({ cols: 94, rows: 5, allowProposedApi: true, windowsPty: { backend: "conpty" } });
  try {
    const prompt = "PS C:\\Users\\user\\AppData\\Local\\Temp\\NexusDesk-resize-fixture\\目录\\long path for terminal prompt verification> ";
    await write(terminal, Array.from({ length: 5 }, (_, row) => `\x1b[${row + 1};1H\x1b[37;40m${" ".repeat(94)}`).join("") + `\x1b[0m\x1b[1;1H${prompt}`);
    for (const cols of [19, 94, 19, 94]) {
      assert.ok(resizeWindowsShellPrompt(terminal, cols, 5));
      assert.equal(promptBeforeCursor(terminal), prompt);
      const buffer = terminal.buffer.active;
      assert.equal(buffer.baseY, Math.max(0, Math.ceil((prompt.length + 2) / cols) - 5));
    }
    await write(terminal, "x");
    assert.equal(promptBeforeCursor(terminal), prompt + "x");
  } finally {
    terminal.dispose();
  }
});

test("an exact-width prompt keeps its pending wrap when the grid shrinks", async () => {
  const terminal = new Terminal({ cols: 40, rows: 5, allowProposedApi: true, windowsPty: { backend: "conpty" } });
  try {
    const prompt = "PS C:\\NexusDesk> ";
    await write(terminal, prompt);
    assert.ok(resizeWindowsShellPrompt(terminal, prompt.length, 5));
    assert.equal(terminal.buffer.active.cursorX, prompt.length);
    await write(terminal, "x");
    assert.equal(terminal.buffer.active.cursorY, 1);
    assert.equal(terminal.buffer.active.cursorX, 1);
    assert.ok(terminal.buffer.active.getLine(1).isWrapped);
  } finally {
    terminal.dispose();
  }
});
