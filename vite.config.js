import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: {
      buffer: 'buffer/',
    },
  },
  define: {
    'global': 'globalThis',
  },
  server: {
    hmr: { host: '127.0.0.1' },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
