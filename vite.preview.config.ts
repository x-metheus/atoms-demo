import path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const rootDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  publicDir: false,
  resolve: {
    tsconfigPaths: true,
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: path.resolve(rootDir, "src/preview/generated"),
    emptyOutDir: true,
    sourcemap: false,
    minify: true,
    cssCodeSplit: false,
    target: "es2020",
    lib: {
      entry: path.resolve(rootDir, "src/preview/runtime.ts"),
      name: "__AtomsPreviewRuntime",
      formats: ["iife"],
      fileName: () => "preview-runtime.iife.js",
    },
  },
})
