import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  server: {
    host: '127.0.0.1',
    proxy: { '/api': process.env.VITE_API_TARGET ?? 'http://127.0.0.1:3000' },
  },
  build: { outDir: '../dist-web', emptyOutDir: true },
});
