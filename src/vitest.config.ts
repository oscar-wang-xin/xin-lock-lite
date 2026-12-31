import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['spike/**', 'node_modules/**', 'dist/**'],
    environment: 'happy-dom',
    globals: false,
  },
});
