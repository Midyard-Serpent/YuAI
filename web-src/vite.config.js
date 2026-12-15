import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  build: {
    outDir: '../web/dist',
    emptyOutDir: true
  },
  server: {
    port: 43231,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:43230',
        changeOrigin: true
      }
    }
  }
})
