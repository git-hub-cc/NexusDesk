import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as icons from 'lucide-react';
import ts from 'typescript';
import { createRequire } from 'node:module';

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

// 与桌面应用使用同一版本的 Lucide，并渲染共享的自定义图标模块。
const require = createRequire(import.meta.url);
const loadModule = async (url) => {
  const source = await readFile(url, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
    },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    require,
    module,
    module.exports,
  );
  return module.exports;
};
const { workspaceIconNames } = await loadModule(
  new URL('../src/lib/icons.ts', import.meta.url),
);
const names = workspaceIconNames.filter((name) => name in icons);
const symbols = names.map((name) => {
  const svg = renderToStaticMarkup(createElement(icons[name]));
  return `<symbol id="${name}" viewBox="0 0 24 24">${svg.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</symbol>`;
});
// 只加载无业务依赖的图标模块，保留嵌套 SVG 和所有图形元素。
for (const [file, names] of [
  [
    'LayoutIcons.tsx',
    ['FullWidthBottomPanelIcon', 'SidebarBottomPanelIcon', 'ScreenshotIcon'],
  ],
  ['CliIcons.tsx', ['OpenAIIcon', 'CodexBrowserIcon']],
]) {
  const customIcons = await loadModule(
    new URL(`../../src/components/icons/${file}`, import.meta.url),
  );
  for (const name of names) {
    if (!workspaceIconNames.includes(name)) continue;
    const svg = renderToStaticMarkup(
      createElement(customIcons[name], name === 'OpenAIIcon' ? { stroke: 'none' } : undefined),
    );
    const attributes = svg
      .match(/^<svg([^>]*)>/)[1]
      .replace(/\s(?:width|height|aria-hidden)="[^"]*"/g, '');
    symbols.push(
      `<symbol id="${name}"${attributes}>${svg.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</symbol>`,
    );
  }
}
await writeFile(
  new URL('workspace-icons.svg', publicDirectory),
  `<svg xmlns="http://www.w3.org/2000/svg">${symbols.join('')}</svg>`,
  'utf8',
);
