import type { IBuffer, Terminal } from "@xterm/xterm";

const SYNC_OUTPUT_MODE = 2026;
const ANCHOR_ROWS = 8;
const ANCHOR_LENGTH = 96;
const MIN_ANCHOR_LENGTH = 32;

const rowText = (buffer: IBuffer, row: number) =>
  buffer.getLine(row)?.translateToString(true).replace(/\s+/gu, "") ?? "";

function captureAnchors(buffer: IBuffer, viewportY: number) {
  // Codex 会提前折行，ConPTY 也可能丢失软换行标志。使用跨行的文本匹配同一段历史。
  const texts = Array.from({ length: ANCHOR_ROWS * 2 }, (_, index) => rowText(buffer, viewportY + index));
  return texts.slice(0, ANCHOR_ROWS).flatMap((text, index) => {
    if (!text) return [];
    const anchor = texts.slice(index).join("").slice(0, ANCHOR_LENGTH);
    return anchor.length >= MIN_ANCHOR_LENGTH ? [{ text: anchor, offset: index }] : [];
  });
}

function findAnchor(buffer: IBuffer, anchors: ReturnType<typeof captureAnchors>) {
  let text = "";
  const starts: number[] = [];
  for (let row = 0; row < buffer.length; row++) {
    starts.push(text.length);
    text += rowText(buffer, row);
  }
  for (const anchor of anchors) {
    const position = text.indexOf(anchor.text);
    if (position < 0 || text.indexOf(anchor.text, position + 1) >= 0) continue;
    const nextRow = starts.findIndex(start => start > position);
    const row = (nextRow < 0 ? starts.length : nextRow) - 1;
    return Math.max(0, Math.min(buffer.baseY, row - anchor.offset));
  }
}

export function trackCodexReplayViewport(terminal: Terminal, beforeErase: () => number | undefined) {
  let synchronizing = false;
  let erasedInFrame = false;
  let pending: { following: boolean; anchors: ReturnType<typeof captureAnchors> } | undefined;
  const cancel = () => { pending = undefined; };
  const handlers = [
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, params => {
      if (params.includes(SYNC_OUTPUT_MODE) && !synchronizing) {
        synchronizing = true;
        erasedInFrame = false;
        cancel();
      }
      return false;
    }),
    terminal.parser.registerCsiHandler({ final: "J" }, params => {
      if (params[0] !== 3) return false;
      const viewportY = beforeErase();
      if (synchronizing && !erasedInFrame && viewportY !== undefined) {
        const buffer = terminal.buffer.active;
        const following = viewportY >= buffer.baseY;
        pending = { following, anchors: following ? [] : captureAnchors(buffer, viewportY) };
      }
      erasedInFrame = true;
      return false;
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, params => {
      if (!params.includes(SYNC_OUTPUT_MODE)) return false;
      synchronizing = false;
      const replay = pending;
      cancel();
      const buffer = terminal.buffer.active;
      if (!replay || buffer.type !== "normal" || !buffer.baseY) return false;
      const target = replay.following ? buffer.baseY : findAnchor(buffer, replay.anchors);
      if (target !== undefined && target !== buffer.viewportY) terminal.scrollToLine(target);
      return false;
    }),
  ];
  return {
    cancel,
    followAfterInput() {
      const buffer = terminal.buffer.active;
      // 清空历史后，xterm 会把视口和历史底部都设为 0，此时输入不会恢复跟随。
      if (pending && buffer.type === "normal" && buffer.baseY === 0 && terminal.options.scrollOnUserInput) {
        pending = { following: true, anchors: [] };
      } else {
        cancel();
      }
    },
    dispose() {
      cancel();
      handlers.forEach(handler => handler.dispose());
    },
  };
}
