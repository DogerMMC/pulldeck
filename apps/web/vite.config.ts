import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

// Dev server proxies the daemon API + WS so `pnpm dev:web` works against a local daemon.
const daemon = process.env.PULLDECK_DAEMON_URL ?? 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: { '@': path.resolve(__dirname, 'src') },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: daemon, changeOrigin: true },
      '/ws': { target: daemon, ws: true, changeOrigin: true },
      '/healthz': { target: daemon, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: {
          echarts: ['echarts'],
          element: ['element-plus'],
        },
      },
    },
  },
});
