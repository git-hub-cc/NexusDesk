import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default defineConfig([
  globalIgnores([
    'dist/**',
    'release/**',
    'src-tauri/resources/software/**',
    'src-tauri/target/**',
    'tests/fixtures/**',
    'content/website/**',
  ]),
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
  },
  {
    files: [
      '*.{js,mjs,cjs}',
      'scripts/**/*.{js,mjs,cjs}',
      'tests/**/*.{js,mjs,cjs}',
      'src-tauri/src/**/*.mjs',
    ],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/**/*.js', 'src-tauri/src/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['src-tauri/src/commands/browser/browser_autofill.js'],
    languageOptions: {
      sourceType: 'script',
      parserOptions: { ecmaFeatures: { globalReturn: true } },
      globals: { site: 'readonly', entries: 'readonly' },
    },
  },
  {
    files: ['src/workers/**/*.js'],
    languageOptions: { globals: globals.worker },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'vite.config.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.browser },
    // TypeScript 已检查未声明标识符，避免对类型名称和环境声明重复误报。
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        ignoreRestSiblings: true,
        destructuredArrayIgnorePattern: '^_',
      }],
    },
  },
  {
    files: ['vite.config.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
]);
