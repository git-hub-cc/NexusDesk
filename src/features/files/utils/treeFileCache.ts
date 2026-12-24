import { isWithinPath, pathKey } from "../../../utils/paths";

// mtime 表示前端读取时间，内容更新由保存或监听事件驱动，
// 无需在每次切换标签页时往返读取元数据。
const entries = new Map<string, { mtime: number; content: string }>();
const pending = new Map<string, Promise<string>>();
const keyFor = pathKey;

export function readCachedTreeFile(path: string, read: (path: string) => Promise<string>): Promise<string> {
  const key = keyFor(path);
  const cached = entries.get(key);
  if (cached) return Promise.resolve(cached.content);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = read(path).then(content => {
    // 缓存失效时也解除进行中读取的关联，避免其重新填充缓存。
    if (pending.get(key) === request) entries.set(key, { mtime: Date.now(), content });
    return content;
  }).finally(() => {
    if (pending.get(key) === request) pending.delete(key);
  });
  pending.set(key, request);
  return request;
}

export function invalidateTreeFiles(paths: string[]) {
  if (!paths.length) { entries.clear(); pending.clear(); return; }
  for (const path of paths) {
    const key = keyFor(path);
    // 目录变化也覆盖后代节点的删除和重命名。
    for (const candidate of new Set([...entries.keys(), ...pending.keys()])) {
      if (isWithinPath(candidate, key)) {
        entries.delete(candidate);
        pending.delete(candidate);
      }
    }
  }
}
