import { defineConfig, lanAccess, tailwind } from '../src/index.ts';

export default defineConfig({
  entries: 'src/*',
  outDir: 'dist',
  url: 'https://demo.test',
  refresh: 'views/**/*.php',
  plugins: [tailwind(), lanAccess()],
});
