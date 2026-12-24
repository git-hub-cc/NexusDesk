import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/features/documents/utils/documentConverter.ts', import.meta.url), 'utf8');
const exports = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(exports);

test('document actions recognize supported formats regardless of path separators and case', () => {
  for (const extension of ['doc', 'docx', 'xls', 'xlsx', 'csv', 'pdf', 'ppt', 'pptx']) {
    assert.equal(exports.isConvertibleDocument(`C:/docs/file.${extension.toUpperCase()}`), true);
  }
  assert.equal(exports.documentExtension('C:\\docs\\file.DOCX'), 'docx');
  assert.equal(exports.isConvertibleDocument('/dir.pdf/note.md'), false);
  assert.equal(exports.isOcrDocument('C:\\docs\\scan.PDF'), true);
  assert.equal(exports.isOcrDocument('/dir.pdf/note.md'), false);
});
