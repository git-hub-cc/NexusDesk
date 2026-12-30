import { samePath } from "../../../utils/paths";

export interface FileTreeEntry {
  id: string;
  name: string;
  isLeaf: boolean;
  missing?: boolean;
  directoryReadState?: "empty" | "failed";
  treeId?: string;
  children?: FileTreeEntry[];
}

export type HiddenLogicalFiles = [path: string, category: string][];

export function isVisibleLogicalEntry(entry: FileTreeEntry, category: FileTreeEntry, hidden: HiddenLogicalFiles) {
  return !hidden.some(([path, name]) => name === category.name && samePath(path, entry.id));
}

export function findLogicalFile(categories: FileTreeEntry[], path: string, hidden: HiddenLogicalFiles) {
  for (const category of categories) {
    const search = (entries: FileTreeEntry[]): string | undefined => {
      for (const entry of entries) {
        if (entry.missing || !isVisibleLogicalEntry(entry, category, hidden)) continue;
        if (entry.isLeaf && samePath(entry.id, path)) return `${category.id}:${entry.id}`;
        const match = entry.children && search(entry.children);
        if (match) return match;
      }
    };
    const match = category.children && search(category.children);
    if (match) return match;
  }
}
