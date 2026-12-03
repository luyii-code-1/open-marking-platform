import { defineConfig } from 'vite'

export default defineConfig({
  root: 'waf-pow',
  base: '/api/waf-pow/',
  publicDir: false,
  build: { outDir: '../dist/waf-pow', emptyOutDir: true },
})
