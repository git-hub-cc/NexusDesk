import {existsSync} from 'node:fs';

const scriptEntry = /\bremotion\s+(?:studio|render|preview)\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/;
export const sourceExtension = /\.[cm]?[jt]sx?$/;

export function projectEntries(manifest) {
  const files = [manifest.scripts?.studio, ...Object.values(manifest.scripts ?? {})]
    .map((script) => typeof script === 'string' && script.match(scriptEntry)?.slice(1).find(Boolean))
    .filter((path) => path && sourceExtension.test(path) && existsSync(path));
  if (files.length) return [...new Set(files)];
  return ['src/index', 'src/remotion/index', 'src/remotion', 'index', 'src/Root']
    .flatMap((name) => ['tsx', 'jsx', 'ts', 'js'].map((ext) => name + '.' + ext))
    .filter((path) => existsSync(path));
}
