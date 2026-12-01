export interface LyricLine { time: number | null; text: string }

export function parseLyrics(value: string): LyricLine[] {
  const timed: LyricLine[] = [];
  const plain: LyricLine[] = [];
  const offset = Number(value.match(/\[offset:([+-]?\d+)\]/i)?.[1] ?? 0) / 1000;
  for (const line of value.split(/\r?\n/)) {
    const stamps = [...line.matchAll(/\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)];
    const text = line.replace(/\[[^\]]*\]/g, "").trim();
    if (stamps.length) {
      for (const stamp of stamps) {
        timed.push({ time: Number(stamp[1]) * 60 + Number(stamp[2])
          + Number(`0.${stamp[3] ?? "0"}`) + offset, text });
      }
    } else if (text) plain.push({ time: null, text });
  }
  return timed.length ? timed.sort((a, b) => a.time! - b.time!) : plain;
}

export function activeLyricIndex(lines: LyricLine[], position: number): number {
  let index = -1;
  for (let i = 0; i < lines.length; i++) {
    const time = lines[i].time;
    if (time === null || time > position) break;
    index = i;
  }
  return index;
}
