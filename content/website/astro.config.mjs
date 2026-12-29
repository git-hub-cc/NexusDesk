import { defineConfig } from 'astro/config';

export default defineConfig({
  site: process.env.SITE_URL || 'https://git-hub-cc.github.io',
  base: process.env.BASE_PATH || '/NexusDesk',
  trailingSlash: 'always',
  output: 'static',
  vite: {
    css: { postcss: { plugins: [] } },
  },
  markdown: {
    shikiConfig: { theme: 'github-dark' },
  },
});
