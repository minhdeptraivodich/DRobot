import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => ({
  // The production data server serves UI, API and Socket.IO at one origin.
  define: mode === 'data-server' ? { 'import.meta.env.VITE_API_URL': JSON.stringify('') } : {},
  plugins: [react(), tailwindcss()],
  server: {
    // Workspace files must not expose the ESP32 control key, Wi-Fi config or SQLite data.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/config.h', '**/mqtt_config.h', '**/*.db', '**/*.db-*'] },
    proxy: {
      '/api': { target: 'http://localhost:3001', changeOrigin: true },
      '/socket.io': { target: 'http://localhost:3001', ws: true, changeOrigin: true },
    },
  },
}));
