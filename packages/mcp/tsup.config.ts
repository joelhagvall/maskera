import { defineConfig } from "tsup"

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
    external: EXTERNAL,
  },
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    dts: false,
    clean: false,
    sourcemap: true,
    treeshake: true,
    minify: true,
    target: "node18",
    banner: { js: "#!/usr/bin/env node" },
    external: EXTERNAL,
  },
])
