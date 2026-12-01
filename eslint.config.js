import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // '.claude' holds Claude-system runtime scripts (e.g. Workflow scripts that legally use
  // top-level return/await) — not app source; eslint must not parse them as ES modules.
  // '**/.tmp-*' / '**/*.tmp-*': gitignored scratch scripts (.gitignore `*.tmp-*`). They never show in
  // `git status` yet failed `--max-warnings 0` lint in the full gate (2026-12-01, scripts/.tmp-q402b.ts).
  { ignores: ['dist', 'dist-server', 'dev-dist', 'coverage', 'playwright-report', 'node_modules', '.claude', '.claire', '.worktrees', '.wrangler', '**/.tmp-*', '**/*.tmp-*'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  // Layering: the client bundle (src/**) must never reach into server/** — server modules pull in
  // node builtins / better-sqlite3 and the dependency direction is server → src/contracts only.
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['**/server/**', '../server/*', '../../server/*'], message: 'src/** must not import from server/** — move the shared piece under src/lib or src/contracts.' }],
      }],
    },
  },
);
