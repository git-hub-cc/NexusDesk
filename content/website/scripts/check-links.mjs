import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const base =
  `/${(process.env.BASE_PATH || '/NexusDesk').replace(/^\/|\/$/g, '')}`.replace(
    /\/$/,
    '',
  );
const errors = [];
let count = 0;

async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await inspect(filename);
    } else if (entry.name.endsWith('.html')) {
      count++;
      const html = await readFile(filename, 'utf8');
      const relative = path.relative(root, filename).split(path.sep).join('/');
      const url = new URL(
        `${base}/${relative.replace(/index\.html$/, '')}`,
        'https://site.test',
      );
      for (const match of html.matchAll(/\b(?:href|src)="([^"<>]+)"/g)) {
        const target = new URL(match[1].replaceAll('&amp;', '&'), url);
        if (target.origin !== url.origin) continue;
        if (
          base &&
          target.pathname !== base &&
          !target.pathname.startsWith(`${base}/`)
        ) {
          errors.push(`${relative}: 链接缺少部署子路径 ${match[1]}`);
          continue;
        }
        let targetPath = path.join(
          root,
          decodeURIComponent(target.pathname.slice(base.length)),
        );
        try {
          if ((await stat(targetPath)).isDirectory())
            targetPath = path.join(targetPath, 'index.html');
          await stat(targetPath);
          if (target.hash && targetPath.endsWith('.html')) {
            const destination = await readFile(targetPath, 'utf8');
            const id = decodeURIComponent(target.hash.slice(1));
            if (!destination.includes(`id="${id}"`))
              errors.push(`${relative}: 章节不存在 ${match[1]}`);
          }
        } catch {
          errors.push(`${relative}: 资源不存在 ${match[1]}`);
        }
      }
    }
  }
}

await inspect(root);
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`已检查 ${count} 个页面的内部链接、章节锚点与静态资源。`);
}
