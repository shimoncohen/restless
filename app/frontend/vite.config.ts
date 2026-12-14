import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const api = { target: 'http://localhost:8080', changeOrigin: true };

export default defineConfig({
  plugins: [react()],
  server: {
    // The page routes (/run/:id) do not start with /runs, so only API calls are proxied.
    proxy: { '/environments': api, '/scenarios': api, '/repos': api, '/profiles': api, '/runs': api },
  },
  test: { include: ['src/**/*.test.ts'] },
});
