import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // Android 端末から tailnet 経由で開けるように、すべてのインターフェースで待ち受ける
    host: true,
    port: 5173,
    strictPort: true,
  },
});
