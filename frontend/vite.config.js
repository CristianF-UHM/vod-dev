import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  server: {
    host: true, // listen on LAN (0.0.0.0), not just localhost
    port: 5173,
    proxy: {
      // Same-origin API from phone/TV: http://<lan-ip>:5173/library → backend :5000
      '/library': 'http://127.0.0.1:5000',
      '/video': 'http://127.0.0.1:5000',
      '/even-track': 'http://127.0.0.1:5000',
      '/subtitles': 'http://127.0.0.1:5000',
      '/poster': 'http://127.0.0.1:5000',
      '/progress': 'http://127.0.0.1:5000',
      '/meta': 'http://127.0.0.1:5000',
    },
  },
})
