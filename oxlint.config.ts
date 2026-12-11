import { defineConfig } from 'oxlint';
import stylistic from '@stylistic/eslint-plugin';

/** formatting via ESLint Stylistic: unlike Prettier, it keeps line breaks as written */
const style = stylistic.configs.customize({ quotes: 'single', semi: true, braceStyle: '1tbs', arrowParens: true });

export default defineConfig({
  jsPlugins: ['@stylistic/eslint-plugin'],
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'node', 'promise'],
  categories: { correctness: 'error' },
  options: { typeAware: true },
  rules: {
    ...style.rules,
    '@stylistic/quotes': ['error', 'single', { avoidEscape: true }],
    '@stylistic/quote-props': ['error', 'as-needed'],
    '@stylistic/operator-linebreak': ['error', 'after', { overrides: { '?': 'before', ':': 'before' } }],
    '@stylistic/list-style': 'off',
  },
  overrides: [
    /** node:test's test() returns a promise the runner tracks */
    { files: ['test/**'], rules: { 'typescript/no-floating-promises': 'off' } },
  ],
  ignorePatterns: ['dist', 'tmp'],
});
