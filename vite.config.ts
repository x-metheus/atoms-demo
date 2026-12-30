import tailwindcss from "@tailwindcss/vite"
import { devtools } from "@tanstack/devtools-vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import { nitro } from "nitro/vite"
import { defineConfig } from "vite"

const config = defineConfig({
  resolve: {
    tsconfigPaths: true,
    dedupe: ["@emnapi/core", "@emnapi/runtime"],
  },
  worker: {
    format: "es",
  },
  optimizeDeps: {
    exclude: [
      "oxc-parser",
      "oxc-transform",
      "@oxc-parser/binding-wasm32-wasip1",
      "@oxc-transform/binding-wasm32-wasip1",
    ],
  },
  plugins: [devtools(), nitro(), tailwindcss(), tanstackStart(), viteReact()],
})

export default config
