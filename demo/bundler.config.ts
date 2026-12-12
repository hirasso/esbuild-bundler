import { defineConfig, lanAccess, tailwindcss } from '../src/index.ts';

export default defineConfig({
  input: 'src/*',
  outDir: 'dist',
  url: 'https://demo.test',
  refresh: 'views/**/*.php',
  plugins: [tailwindcss(), lanAccess()],
});
