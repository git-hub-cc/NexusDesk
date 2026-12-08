export function displayPath(path: string): string {
  return normalizePath(path);
}

export function normalizePath(path: string): string {
  if (path.startsWith("sftp://")) return path.replace(/\/+$/, "");
  const value = path.replace(/\\/g, "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "")
    .replace(/\/+$/, "");
  if (/^[a-z]:$/i.test(value) && /[/\\]$/.test(path)) return `${value}/`;
  return value || (path.startsWith("/") ? "/" : "");
}

export function pathName(path: string): string {
  const value = normalizePath(path);
  return value.split("/").pop() || value;
}

export function parentPath(path: string): string {
  if (path.startsWith("sftp://")) {
    const value = normalizePath(path);
    const rootEnd = value.indexOf("/", "sftp://".length);
    if (rootEnd === -1) return value + "/";
    return value.slice(0, Math.max(rootEnd + 1, value.lastIndexOf("/")));
  }

  const driveRoot = /^(?:[/\\]{2}\?[/\\])?[a-z]:[/\\]/i.exec(path);
  const shareRoot = /^(?:[/\\]{2}\?[/\\]UNC[/\\]|[/\\]{2})[^/\\]+[/\\][^/\\]+/i.exec(path);
  const root = driveRoot?.[0] ?? shareRoot?.[0] ?? (/^[/\\]/.test(path) ? path[0] : "");
  const value = path.replace(/[/\\]+$/, "");
  const end = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  if (end < root.length) return root || ".";
  return value.slice(0, end);
}

export function pathTitles(paths: readonly string[]): Map<string, string> {
  const unique = new Map(paths.map(path => [pathKey(path), normalizePath(path)]));
  const groups = new Map<string, { key: string; parts: string[]; keyParts: string[] }[]>();
  for (const [key, path] of unique) {
    const filename = pathName(key);
    const group = groups.get(filename) ?? [];
    group.push({ key, parts: path.split("/").reverse(), keyParts: key.split("/").reverse() });
    groups.set(filename, group);
  }
  const titles = new Map<string, string>();
  for (const group of groups.values()) {
    for (const entry of group) {
      let depth = 0;
      for (const other of group) {
        if (entry === other) continue;
        let common = 0;
        while (common < entry.parts.length && common < other.parts.length
          && entry.keyParts[common] === other.keyParts[common]) common++;
        depth = Math.max(depth, common);
      }
      const filename = entry.parts[0];
      titles.set(entry.key, depth >= entry.parts.length ? entry.parts.slice().reverse().join("/")
        : depth === 1 ? `${entry.parts[1]}/${filename}`
        : depth > 1 ? `${entry.parts[depth]}/../${filename}` : filename);
    }
  }
  return titles;
}

export function pathKey(path: string): string {
  const value = normalizePath(path);
  return /^(?:[a-z]:|\/\/)/i.test(value) ? value.toLowerCase() : value;
}

export function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

export function isNonLocalFilePath(path: string): boolean {
  return /^[a-z][a-z\d+.-]+:\/\//i.test(path);
}

export function isWithinPath(path: string, root: string): boolean {
  const candidate = pathKey(path);
  const parent = pathKey(root);
  return candidate === parent || !!parent && candidate.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

export function topLevelPaths(paths: readonly string[], key = pathKey): string[] {
  const unique = new Map(paths.map(path => [key(path), path]));
  const parents = [...unique.keys()].filter(Boolean);
  return [...unique].filter(([path]) => !parents.some(parent =>
    parent !== path && path.startsWith(parent.endsWith("/") ? parent : `${parent}/`)))
    .map(([, path]) => path);
}
