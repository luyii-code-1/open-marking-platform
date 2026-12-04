import { defineConfig } from 'vite'

export default defineConfig({
  root: 'waf-pow',
  base: '/api/waf-pow/',
  publicDir: false,
  // Open tabs also load this worker while the regular application assets are gated.
  worker: { rollupOptions: { output: { entryFileNames: 'assets/pow-worker-v1.js' } } },
  build: { outDir: '../dist/waf-pow', emptyOutDir: true },
})
