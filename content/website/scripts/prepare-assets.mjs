import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as icons from 'lucide-react';
import ts from 'typescript';
import { createRequire } from 'node:module';

const publicDirectory = new URL('../public/', import.meta.url);
await mkdir(publicDirectory, { recursive: true });
await cp(
  new URL('../../../src/assets/nexusdesk.svg', import.meta.url),
  new URL('logo.svg', publicDirectory),
);
await cp(
  new URL('../../docs/assets/', import.meta.url),
  new URL('assets/', publicDirectory),
  { recursive: true },
);

// 与桌面应用使用同一版本的 Lucide。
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
const openAiSvg = await readFile(
  new URL('../../../src/assets/cli/openai.svg', import.meta.url),
  'utf8',
);
for (const [name, file] of [
  ['FullWidthBottomPanelIcon', 'layout/bottom-panel-full-width.svg'],
  ['SidebarBottomPanelIcon', 'layout/bottom-panel-sidebar-width.svg'],
  ['ScreenshotIcon', 'layout/screenshot.svg'],
  ['OpenAIIcon', 'cli/openai.svg'],
  ['CodexBrowserIcon', 'cli/codex-browser.svg'],
]) {
  if (!workspaceIconNames.includes(name)) continue;
  const svg = name === 'OpenAIIcon'
    ? openAiSvg
    : await readFile(new URL(`../../../src/assets/${file}`, import.meta.url), 'utf8');
  const [, attributes, content] = svg.trim().match(/^<svg([^>]*)>([\s\S]*)<\/svg>$/);
  const symbolAttributes = attributes.replace(
    /\s(?:xmlns|width|height|aria-hidden|style)="[^"]*"/g,
    '',
  );
  const codexMark = name === 'CodexBrowserIcon'
    ? openAiSvg.trim().replace(
        /^<svg([^>]*)>/,
        (_, attrs) => `<svg${attrs.replace(/\s(?:width|height|style)="[^"]*"/g, '')} x="7" y="10" width="10.8" height="10.8" stroke="none">`,
      )
    : '';
  symbols.push(`<symbol id="${name}"${symbolAttributes}>${content}${codexMark}</symbol>`);
}
await writeFile(
  new URL('workspace-icons.svg', publicDirectory),
  `<svg xmlns="http://www.w3.org/2000/svg">${symbols.join('')}</svg>`,
  'utf8',
);
