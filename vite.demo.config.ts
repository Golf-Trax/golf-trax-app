import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

/**
 * The try-it page: the real phone app beside a stand-in watch that runs the same
 * score core. Static files with relative paths; no network, sign-in or analytics.
 */
export default defineConfig({
  root: path.resolve(__dirname, 'demo'),
  base: './',
  mode: 'demo',
  envDir: path.resolve(__dirname, 'demo'),
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  define: { __APP_VERSION__: JSON.stringify('try-it') },
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, 'dist-demo'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'demo/index.html'),
        phone: path.resolve(__dirname, 'demo/phone.html'),
      },
    },
  },
})
