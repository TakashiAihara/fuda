import react from '@vitejs/plugin-react';
import { defineConfig, type ProxyOptions } from 'vite';

/**
 * The screen is served by the same server as the API, so in development the
 * proxy stands in for that: `/api` and `/health` go to the running server and
 * everything else is served from here.
 */
const fuda: ProxyOptions = {
  target: 'http://localhost:8787',
  changeOrigin: true,
  // fuda lets no other origin write, and this one stands in for its own.
  configure: (proxy) => {
    proxy.on('proxyReq', (sent, request) => {
      if (request.headers.origin === `http://${request.headers.host}`) {
        sent.setHeader('origin', 'http://localhost:8787');
      }
    });
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': fuda,
      '/health': fuda,
    },
  },
  build: {
    outDir: 'dist',
  },
});
