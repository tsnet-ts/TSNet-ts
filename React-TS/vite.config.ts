import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'

// Cross-origin isolation, so the simulation can use SharedArrayBuffer and run
// one MOC run on several threads. GitHub Pages cannot set headers; there
// public/coi-sw.js adds them from a service worker.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

// https://vite.dev/config/
export default defineConfig({
  // Set VITE_BASE_PATH=/REPO_NAME/ for GitHub Pages (e.g. /TSNet-ts/)
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@tsnet-ts/ts-net': path.resolve(__dirname, '../TSNET-TS/src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@tsnet-ts/ts-net'],
  },
})
