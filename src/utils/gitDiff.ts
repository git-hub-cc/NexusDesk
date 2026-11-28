export interface DiffCell {
  number: number;
  text: string;
  changed: boolean;
  noNewline?: boolean;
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
