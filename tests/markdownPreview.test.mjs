import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

test('Markdown preview delegates rendering to Rust without a browser worker', () => {
    const source = fs.readFileSync(new URL('../src/components/editor/MarkdownEditor.tsx', import.meta.url), 'utf8');
    assert.match(source, /invoke<string>\("render_markdown", \{ markdown: content \}\)/);
    assert.doesNotMatch(source, /markdownPreview\.worker|new Worker|postMessage|workerRef|requestRef/);
});

test('asset resolution preserves Base64 and decodes exported local image filenames', () => {
    const source = fs.readFileSync(new URL('../src/utils/assets.ts', import.meta.url), 'utf8');
    const js = ts.transpileModule(source.replace(/^import .*;\r?\n/m, '').replace(/export /g, ''), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    const { resolveAsset, imageUrl } = new Function('convertFileSrc', js + '\nreturn { resolveAsset, imageUrl };')(() => { throw new Error('unexpected local conversion'); });
    const base64 = 'data:image/png;base64,aGVsbG8=';
    assert.equal(resolveAsset('C:/docs/note.md', base64), base64);
    assert.equal(imageUrl(base64), base64);
    assert.equal(resolveAsset('C:/docs/note.md', '.asset/image%20(1).png'), 'C:/docs/.asset/image (1).png');
});
