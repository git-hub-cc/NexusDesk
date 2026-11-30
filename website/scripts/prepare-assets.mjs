import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as icons from 'lucide-react';

const publicDirectory = new URL('../public/', import.meta.url);
await mkdir(publicDirectory, { recursive: true });
await cp(
  new URL('../../src/assets/nexusdesk.svg', import.meta.url),
  new URL('logo.svg', publicDirectory),
);
await cp(
  new URL('../../docs/assets/', import.meta.url),
  new URL('assets/', publicDirectory),
  { recursive: true },
);

// 与桌面应用使用同一版本的 Lucide，并从源码提取自定义图标。
const names = [
  'PanelLeft',
  'PanelRight',
  'Settings',
  'Mic',
  'Folder',
  'FolderOpen',
  'FolderClosed',
  'FolderCode',
  'FolderCheck',
  'File',
  'FileText',
  'FileCode',
  'FileJson',
  'Tags',
  'Network',
  'ChevronDown',
  'ChevronRight',
  'X',
  'Minus',
  'Square',
  'Compass',
  'Music2',
  'Video',
  'MessageCircle',
  'Smartphone',
  'GitBranch',
  'GitCommitHorizontal',
  'Upload',
  'Braces',
  'Terminal',
  'ClipboardCheck',
  'TriangleAlert',
];
const symbols = names.map((name) => {
  const svg = renderToStaticMarkup(createElement(icons[name]));
  return `<symbol id="${name}" viewBox="0 0 24 24">${svg.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</symbol>`;
});
for (const [file, names] of [
  [
    'layout/ActivityBar.tsx',
    ['FullWidthBottomPanelIcon', 'SidebarBottomPanelIcon', 'ScreenshotIcon'],
  ],
  ['icons/CliIcons.tsx', ['OpenAIIcon', 'CodexBrowserIcon']],
]) {
  const source = await readFile(
    new URL(`../../src/components/${file}`, import.meta.url),
    'utf8',
  );
  for (const name of names) {
    const body = source.split(`function ${name}(`)[1]?.split('\n}')[0];
    if (!body) throw new Error(`未找到应用图标：${name}`);
    let shapes = [...body.matchAll(/<(?:path|rect)\s[^>]*\/>/g)]
      .map(([shape]) => shape)
      .join('');
    if (name === 'CodexBrowserIcon') {
      shapes +=
        '<svg x="7" y="10" width="10.8" height="10.8" viewBox="0 0 24 24" fill="currentColor" stroke="none"><use href="#OpenAIIcon"/></svg>';
    }
    symbols.push(
      `<symbol id="${name}" viewBox="0 0 24 24"${name === 'OpenAIIcon' ? ' fill="currentColor" stroke="none"' : ''}>${shapes}</symbol>`,
    );
  }
}
await writeFile(
  new URL('workspace-icons.svg', publicDirectory),
  `<svg xmlns="http://www.w3.org/2000/svg">${symbols.join('')}</svg>`,
  'utf8',
);
