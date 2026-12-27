import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// In development the API runs on :3000; the dashboard always calls relative URLs (/admin/...), so there is no CORS.
// In production nginx plays the same role (see nginx.conf).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/admin': 'http://localhost:3000' } },
  build: { outDir: 'dist', sourcemap: false },
  test: { environment: 'jsdom', globals: true, setupFiles: ['./tests/setup.ts'], css: false },
});
