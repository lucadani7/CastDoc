import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // in development, /api is proxied to the local backend (set VITE_API_URL in production)
    proxy: { '/api': 'http://localhost:3001' },
  },
});
