import type { IBuffer, IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";
import { terminalPromptInput } from "./terminalHistory";

interface MutableBufferLine {
  replaceCells(start: number, end: number, cell: IBufferCell): void;
}

interface MutableBuffer {
  x: number;
  y: number;
  lines: { get(row: number): MutableBufferLine | undefined };
  getNullCell(): IBufferCell;
}

function wrappedWidth(buffer: IBuffer, line: IBufferLine, row: number, cols: number): number {
  const lastCell = line.getCell(cols - 1);
  const nextCell = buffer.getLine(row + 1)?.getCell(0);
  return lastCell?.getWidth() === 1 && lastCell.getChars() === "" && nextCell?.getWidth() === 2 ? cols - 1 : cols;
}

function isScreenPadding(cell: IBufferCell): boolean {
  const chars = cell.getChars();
  // 调用处将 ConPTY 的 ANSI 黑色设置成与默认背景相同。
  const usesBackground = cell.isBgDefault() || (cell.isBgPalette() && cell.getBgColor() === 0);
  return cell.getWidth() === 1 && (chars === "" || chars === " ") && usesBackground
    && !cell.isInverse() && !cell.isUnderline() && !cell.isStrikethrough() && !cell.isOverline();
}

export function resizeWindowsShellPrompt(terminal: Terminal, cols: number, rows: number): boolean {
  const buffer = terminal.buffer.active;
  if (cols === terminal.cols || buffer.type !== "normal" || terminal.modes.originMode) return false;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const cursorCol = buffer.cursorX;
  let start = cursorRow;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  if (!buffer.getLine(start)?.translateToString(false, 0, 3).startsWith("PS ")) return false;

  let prompt = "";
  let offset = cursorCol;
  for (let row = start; row <= cursorRow; row++) {
    const line = buffer.getLine(row);
    if (!line) return false;
    const width = row === cursorRow ? cursorCol : wrappedWidth(buffer, line, row, terminal.cols);
    prompt += line.translateToString(false, 0, width);
    if (row < cursorRow) offset += width;
  }
  if (terminalPromptInput(prompt) === undefined) return false;

  // ConPTY 用普通空格初始化屏幕。它们会被 xterm 当成文本重排到光标下方。
  const end = buffer.baseY + terminal.rows;
  for (let row = cursorRow; row < end; row++) {
    const line = buffer.getLine(row);
    for (let col = row === cursorRow ? cursorCol : 0; line && col < terminal.cols; col++) {
      const cell = line.getCell(col);
      if (cell && !isScreenPadding(cell)) return false;
    }
  }

  // xterm 6 没有公开的单元格写入或光标定位 API。直接更新缓冲区以保留列末待换行状态。
  const native = (terminal as unknown as { _core?: { buffers?: { active?: MutableBuffer } } })._core?.buffers?.active;
  if (!native || typeof native.getNullCell !== "function" || typeof native.lines?.get(cursorRow)?.replaceCells !== "function") return false;
  const anchor = terminal.registerMarker(start - cursorRow);
  if (!anchor) return false;
  const reflowCursorLine = terminal.options.reflowCursorLine;
  try {
    const blank = native.getNullCell();
    for (let row = cursorRow; row < end; row++) {
      native.lines.get(row)?.replaceCells(row === cursorRow ? cursorCol : 0, terminal.cols, blank);
    }
    terminal.options.reflowCursorLine = true;
    terminal.resize(cols, rows);
    if (!anchor.isDisposed) {
      let row = anchor.line;
      let line = buffer.getLine(row);
      while (line && buffer.getLine(row + 1)?.isWrapped) {
        const width = wrappedWidth(buffer, line, row, cols);
        if (offset < width) break;
        offset -= width;
        line = buffer.getLine(++row);
      }
      if (line && row >= buffer.baseY && row < buffer.baseY + rows) {
        native.x = Math.min(offset, cols);
        native.y = row - buffer.baseY;
      }
    }
    return true;
  } finally {
    terminal.options.reflowCursorLine = reflowCursorLine;
    anchor.dispose();
  }
}
