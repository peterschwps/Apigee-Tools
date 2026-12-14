// ESLint goes into its own bundle, dist/eslint.js, which javascript.ts loads
// when the first script is linted, so activating the extension and starting
// the CLI do not parse it.
export { Linter } from 'eslint/universal';
