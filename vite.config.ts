import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 多入口打包：
//   mode=desktop → 桌面端 Tauri WebView2 控制台，输出 dist/
//   mode=mobile   → 手机端 Web 客户端，输出 dist-mobile/（由 Rust 二进制内嵌托管）
export default defineConfig(({ mode }) => {
  const isMobile = mode === 'mobile'
  // 手机端入口重命名为 index.html，供 Rust 以 https://<IP>:8443/ 直接托管
  const renameMobileEntry = {
    name: 'localvox:rename-mobile-entry',
    apply: 'build' as const,
    closeBundle() {
      const src = path.resolve(__dirname, 'dist-mobile', 'mobile.html')
      const dst = path.resolve(__dirname, 'dist-mobile', 'index.html')
      if (fs.existsSync(src)) fs.renameSync(src, dst)
    },
  }
  return {
    plugins: [vue(), ...(isMobile ? [renameMobileEntry] : [])],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    build: {
      outDir: isMobile ? 'dist-mobile' : 'dist',
      emptyOutDir: true,
      target: isMobile ? 'es2020' : 'es2021',
      minify: 'esbuild',
      rollupOptions: {
        input: isMobile ? fileURLToPath(new URL('./mobile.html', import.meta.url)) : fileURLToPath(new URL('./index.html', import.meta.url)),
        output: {
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
    server: {
      host: '127.0.0.1',
    },
  }
})
