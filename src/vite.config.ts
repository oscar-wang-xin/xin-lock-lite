import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// Product frontend root = this directory (src/); sources live in src/src, build to src/dist.
export default defineConfig({
  plugins: [vue()],
  base: './',
  server: { port: 5180, strictPort: true, host: '127.0.0.1' },
  build: { outDir: 'dist', target: 'es2022' },
});
