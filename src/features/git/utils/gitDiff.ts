export interface DiffRange {
  from: number;
  to: number;
}

export interface DiffCell {
  number: number;
  text: string;
  changed: boolean;
  noNewline?: boolean;
  inlineChanges?: DiffRange[];
}
export interface DiffRow { left?: DiffCell; right?: DiffCell; heading?: string }

export interface DiffChange {
  start: number;
  end: number;
  leftLine: number;
  rightLine: number;
  leftCount: number;
  rightCount: number;
  kind: "added" | "removed" | "modified";
}

export interface DiffModel { rows: DiffRow[]; changes: DiffChange[]; binary: boolean }

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const maxBlockWork = 500_000;
const maxModelWork = 4_000_000;

function characterMatches(left: Intl.SegmentData[], right: Intl.SegmentData[], lengths: Uint16Array) {
  const width = right.length + 1;
  lengths.fill(0, 0, width);
  for (let i = 1; i <= left.length; i++) {
    lengths[i * width] = 0;
    for (let j = 1; j <= right.length; j++) {
      const index = i * width + j;
      lengths[index] = left[i - 1].segment === right[j - 1].segment
        ? lengths[index - width - 1] + 1
        : Math.max(lengths[index - width], lengths[index - 1]);
    }
  }
  return lengths[left.length * width + right.length];
}

function inlineChanges(left: Intl.SegmentData[], right: Intl.SegmentData[], lengths: Uint16Array) {
  characterMatches(left, right, lengths);
  const removed: DiffRange[] = [];
  const added: DiffRange[] = [];
  const mark = (ranges: DiffRange[], { index, segment }: Intl.SegmentData) => {
    const next = ranges.at(-1);
    if (next?.from === index + segment.length) next.from = index;
    else ranges.push({ from: index, to: index + segment.length });
  };
  const width = right.length + 1;
  let i = left.length, j = right.length;
  while (i || j) {
    if (i && j && left[i - 1].segment === right[j - 1].segment) {
      i--;
      j--;
    } else if (i && (!j || lengths[(i - 1) * width + j] >= lengths[i * width + j - 1])) {
      mark(removed, left[--i]);
    } else {
      mark(added, right[--j]);
    }
  }
  return [removed.reverse(), added.reverse()];
}

function alignChangedRows(left: DiffCell[], right: DiffCell[]): DiffRow[] {
  // 偏移量以 UTF-16 计，供 JavaScript 切片和 CodeMirror 定位。
  const segment = (cell: DiffCell) => [...segmenter.segment(cell.text.replace(/\r$/, ""))];
  const oldLines = left.map(segment);
  const newLines = right.map(segment);
  const maxWidth = (lines: Intl.SegmentData[][]) => lines.reduce((max, line) => Math.max(max, line.length + 1), 1);
  const lengths = new Uint16Array(maxWidth(oldLines) * maxWidth(newLines));
  const width = right.length + 1;
  const scores = new Float64Array((left.length + 1) * width);
  const paired = new Uint8Array(scores.length);
  for (let i = 1; i <= left.length; i++) {
    for (let j = 1; j <= right.length; j++) {
      const index = i * width + j;
      const before = oldLines[i - 1];
      const after = newLines[j - 1];
      const total = before.length + after.length;
      const similarity = total ? 2 * characterMatches(before, after, lengths) / total : 1;
      const skip = Math.max(scores[index - width], scores[index - 1]);
      const pair = scores[index - width - 1] + similarity;
      // 低相似度的行保留整行颜色，避免把零散巧合标成相同内容。
      if (similarity >= 0.5 && pair >= skip) {
        scores[index] = pair;
        paired[index] = 1;
      } else {
        scores[index] = skip;
      }
    }
  }

  const matches: [number, number][] = [];
  let i = left.length, j = right.length;
  while (i && j) {
    const index = i * width + j;
    if (paired[index]) matches.push([--i, --j]);
    else if (scores[index - width] >= scores[index - 1]) i--;
    else j--;
  }
  const rows: DiffRow[] = [];
  let oldIndex = 0, newIndex = 0;
  const appendUnpaired = (oldEnd: number, newEnd: number) => {
    while (oldIndex < oldEnd || newIndex < newEnd) {
      rows.push({
        left: oldIndex < oldEnd ? left[oldIndex++] : undefined,
        right: newIndex < newEnd ? right[newIndex++] : undefined,
      });
    }
  };
  for (const [oldMatch, newMatch] of matches.reverse()) {
    appendUnpaired(oldMatch, newMatch);
    const [removed, added] = inlineChanges(oldLines[oldIndex], newLines[newIndex], lengths);
    rows.push({
      left: { ...left[oldIndex++], inlineChanges: removed },
      right: { ...right[newIndex++], inlineChanges: added },
    });
  }
  appendUnpaired(left.length, right.length);
  return rows;
}

export function addInlineDiff(model: DiffModel): DiffModel {
  const rows: DiffRow[] = [];
  let previousEnd = 0;
  let remainingWork = maxModelWork;
  const changes = model.changes.map(change => {
    for (let i = previousEnd; i < change.start; i++) rows.push(model.rows[i]);
    const start = rows.length;
    const block = model.rows.slice(change.start, change.end + 1);
    let alignedRows = block;
    if (change.kind === "modified") {
      const left = block.flatMap(row => row.left ? [row.left] : []);
      const right = block.flatMap(row => row.right ? [row.right] : []);
      const size = (cells: DiffCell[]) => cells.reduce((total, cell) => total + cell.text.length + 1, 0);
      const work = size(left) * size(right);
      if (left.length && right.length && work <= Math.min(maxBlockWork, remainingWork)) {
        alignedRows = alignChangedRows(left, right);
        remainingWork -= work;
      }
    }
    for (const row of alignedRows) rows.push(row);
    previousEnd = change.end + 1;
    return { ...change, start, end: rows.length - 1 };
  });
  for (let i = previousEnd; i < model.rows.length; i++) rows.push(model.rows[i]);
  return { ...model, rows, changes };
}
