import { readFileSync } from "node:fs"
import { defineConfig } from "tsup"

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string
}

const DEFINE = {
  __MASKERA_MCP_VERSION__: JSON.stringify(pkg.version),
}

const EXTERNAL = [
  "maskera",
  "@maskera/core",
  "@huggingface/transformers",
  "fflate",
  "pdf-lib",
  "pdfjs-dist",
  "pdfjs-dist/legacy/build/pdf.mjs",
  "@napi-rs/canvas",
  "tesseract.js",
]

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: true,
    clean: true,
    sourcemap: true,
    treeshake: true,
    target: "node18",
    define: DEFINE,
    external: EXTERNAL,
  },
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    dts: false,
    clean: false,
    splitting: true,
    sourcemap: true,
    treeshake: true,
    minify: true,
    target: "node18",
    define: DEFINE,
    external: EXTERNAL,
  },
])
