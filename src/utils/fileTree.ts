export interface FileTreeEntry {
  id: string;
  name: string;
  isLeaf: boolean;
  missing?: boolean;
  treeId?: string;
  children?: FileTreeEntry[];
}
