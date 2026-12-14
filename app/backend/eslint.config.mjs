import eslint from '@eslint/js';
import vitestPlugin from '@vitest/eslint-plugin';
import eslintConfigPrettier from 'eslint-config-prettier';
import { flatConfigs as importConfigs } from 'eslint-plugin-import-x';
import unicorn from 'eslint-plugin-unicorn';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const namingConventions = [
  'error',
  { selector: 'default', format: ['camelCase'] },
  { selector: 'variable', format: ['camelCase', 'UPPER_CASE'] },
  { selector: 'variable', format: ['PascalCase'], filter: { regex: '^.*Provider$', match: true } },
  { selector: 'parameter', format: ['camelCase'], leadingUnderscore: 'allow' },
  { selector: 'memberLike', modifiers: ['private'], format: ['camelCase'] },
  { selector: 'enumMember', format: ['UPPER_CASE'] },
  {
    selector: [
      'classProperty',
      'objectLiteralProperty',
      'typeProperty',
      'classMethod',
      'objectLiteralMethod',
      'typeMethod',
      'accessor',
      'enumMember',
    ],
    format: null,
    modifiers: ['requiresQuotes'],
  },
  { selector: 'typeLike', format: ['PascalCase'] },
];

const typescriptRules = {
  name: 'typescript-eslint/rules',
  rules: {
    '@typescript-eslint/array-type': ['error', { default: 'array' }],
    '@typescript-eslint/ban-ts-comment': 'warn',
    '@typescript-eslint/ban-tslint-comment': 'error',
    '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
    '@typescript-eslint/explicit-function-return-type': 'warn',
    '@typescript-eslint/explicit-member-accessibility': 'error',
    '@typescript-eslint/member-ordering': 'warn',
    '@typescript-eslint/method-signature-style': 'error',
    '@typescript-eslint/no-empty-interface': 'off',
    curly: 'error',
    camelcase: 'off',
    'no-lonely-if': 'error',
    '@typescript-eslint/naming-convention': namingConventions,
    '@typescript-eslint/no-base-to-string': 'warn',
    '@typescript-eslint/no-confusing-non-null-assertion': 'error',
    '@typescript-eslint/no-extraneous-class': 'warn',
    '@typescript-eslint/no-unnecessary-boolean-literal-compare': 'error',
    '@typescript-eslint/no-unnecessary-condition': 'error',
    '@typescript-eslint/no-unnecessary-type-arguments': 'warn',
    '@typescript-eslint/prefer-literal-enum-member': 'error',
    '@typescript-eslint/prefer-nullish-coalescing': 'warn',
    '@typescript-eslint/prefer-optional-chain': 'warn',
    '@typescript-eslint/prefer-readonly': 'error',
    '@typescript-eslint/prefer-string-starts-ends-with': 'error',
    '@typescript-eslint/promise-function-async': 'error',
    '@typescript-eslint/require-array-sort-compare': 'warn',
    '@typescript-eslint/strict-boolean-expressions': 'warn',
    '@typescript-eslint/switch-exhaustiveness-check': 'error',
    '@typescript-eslint/no-magic-numbers': ['error', { ignoreArrayIndexes: true, ignore: [1, 0], ignoreNumericLiteralTypes: true }],
    '@typescript-eslint/default-param-last': 'error',
    '@typescript-eslint/no-dupe-class-members': 'error',
    '@typescript-eslint/no-unused-expressions': 'error',
    '@typescript-eslint/no-unused-vars': ['warn', { ignoreRestSiblings: true }],
    '@typescript-eslint/return-await': 'error',
    '@typescript-eslint/consistent-type-imports': 'error',
  },
};

const testFiles = ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/*.spec.tsx'];

const vitestRules = {
  name: 'vitest/rules',
  files: testFiles,
  plugins: { vitest: vitestPlugin },
  rules: {
    ...vitestPlugin.configs.recommended.rules,
    'vitest/expect-expect': ['error', { assertFunctionNames: ['expect', 'expectTypeOf', 'expectResponseStatus'] }],
    'vitest/padding-around-all': 'warn',
    'vitest/prefer-expect-resolves': 'warn',
    'vitest/prefer-hooks-in-order': 'warn',
    'vitest/prefer-to-have-length': 'warn',
    'vitest/prefer-strict-boolean-matchers': 'warn',
    'vitest/require-top-level-describe': 'warn',
    'vitest/prefer-equality-matcher': 'warn',
    'vitest/valid-title': ['warn', { mustMatch: { it: ['^should .+.$'] } }],
  },
};

// Comes after the rules above because it only turns rules off.
const testOverrides = {
  name: 'tests/disabled-rules',
  files: testFiles,
  rules: {
    '@typescript-eslint/no-magic-numbers': 'off',
    '@typescript-eslint/explicit-function-return-type': 'off',
  },
};

const unicornRules = {
  name: 'unicorn',
  plugins: { unicorn },
  rules: {
    'unicorn/no-lonely-if': 'error',
    'unicorn/no-negation-in-equality-check': 'error',
    'unicorn/no-new-buffer': 'error',
    'unicorn/no-typeof-undefined': 'error',
    'unicorn/no-unnecessary-await': 'error',
    'unicorn/prefer-node-protocol': 'error',
    'unicorn/prefer-structured-clone': 'error',
  },
};

const importRules = {
  name: 'import-x/rules',
  files: ['**/*.ts?(x)'],
  ignores: ['eslint.config.*'],
  languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
  rules: {
    'import-x/order': [
      'error',
      {
        pathGroups: [
          { pattern: '@**', group: 'external', position: 'after' },
          { pattern: '@*/**', group: 'external', position: 'after' },
        ],
      },
    ],
    'import-x/first': 'error',
    'import-x/exports-last': 'error',
    'import-x/newline-after-import': 'error',
  },
};

export default defineConfig(
  vitestRules,
  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  typescriptRules,
  testOverrides,
  unicornRules,
  importConfigs.recommended,
  { name: 'import-x/typescript', ...importConfigs.typescript },
  importRules,
  { name: 'global-ignores', ignores: ['.husky', 'coverage', 'reports', 'dist', 'node_modules', '**/*.{js,mjs,cjs}', 'helm'] },
  { name: 'parser-options', languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
  { name: 'prettier/disabled-rules', ...eslintConfigPrettier },
  { ignores: ['vitest.config.mts', 'src/db/prisma/generated/**', 'src/openapi.d.ts'] }
);
