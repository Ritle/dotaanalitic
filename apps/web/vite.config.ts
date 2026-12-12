import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
const apiProxy = { target: process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000', changeOrigin: true };
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': apiProxy, '/health': apiProxy, '^/ready(?:\\?|$)': apiProxy }
  }
});
