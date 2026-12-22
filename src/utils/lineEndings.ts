import { diff } from "@codemirror/merge";
import type { ChangeDesc, Text } from "@codemirror/state";

export const lineEndings = { LF: "\n", CRLF: "\r\n", CR: "\r" } as const;
export type LineEnding = keyof typeof lineEndings;
const endingNames = { "\n": "LF", "\r\n": "CRLF", "\r": "CR" } as const;
const lineBreak = /\r\n|\r|\n/g;

export function detectLineEnding(content: string): LineEnding | "混合" | undefined {
  let first: string | undefined;
  for (const [ending] of content.matchAll(lineBreak)) {
    first ??= ending;
    if (first !== ending) return "混合";
  }
  return first === undefined ? undefined : endingNames[first as keyof typeof endingNames];
}

export function convertLineEndings(content: string, ending: LineEnding) {
  return content.replace(lineBreak, lineEndings[ending]);
}

export function preserveLineEndings(previous: string, normalized: string, transaction?: { before: Text; changes: ChangeDesc }) {
  const ending = detectLineEnding(previous);
  if (ending === undefined || ending === "LF") return normalized;
  if (ending !== "混合") return convertLineEndings(normalized, ending);

  const before = convertLineEndings(previous, "LF");
  if (normalized === before) return previous;
  const edits: { fromA: number; toA: number; toB: number }[] = [];
  if (transaction && transaction.before.toString() === before) {
    transaction.changes.iterChangedRanges((fromA, toA, _fromB, toB) => edits.push({ fromA, toA, toB }));
  } else {
    edits.push(...diff(before, normalized, { scanLimit: 500, timeout: 30 }));
  }
  const endings = new Map<number, string>();
  let extra = 0;
  let delta = 0;
  let editIndex = 0;
  for (const match of previous.matchAll(lineBreak)) {
    const position = match.index - extra;
    extra += match[0].length - 1;
    while (edits[editIndex] && edits[editIndex].toA <= position) {
      const edit = edits[editIndex++];
      delta = edit.toB - edit.toA;
    }
    if (!edits[editIndex] || position < edits[editIndex].fromA) {
      endings.set(position + delta, match[0]);
    }
  }
  const fallback = previous.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  return normalized.replace(/\n/g, (_, position: number) => endings.get(position) ?? fallback);
}
