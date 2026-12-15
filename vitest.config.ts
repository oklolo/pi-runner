import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  // 与 electron-vite 保持一致：?asset 导出路径，不执行独立 CLI 脚本。
  plugins: [{
    name: 'electron-asset-path', enforce: 'pre',
    load(id) {
      if (id.endsWith('?asset')) return `export default ${JSON.stringify(id.slice(0, -6))}`
    }
  }],
  define: { __APP_VERSION__: JSON.stringify('0.0.0-test') },
  resolve: { alias: { '@': fileURLToPath(new URL('./src/renderer/src', import.meta.url)) } }
})
