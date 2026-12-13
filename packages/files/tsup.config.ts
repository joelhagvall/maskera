import { defineConfig } from "tsup"

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  treeshake: true,
  minifySyntax: true,
  minifyWhitespace: true,
  target: "es2022",
  external: ["@maskera/core", "fflate", "pdf-lib", "pdfjs-dist", "@napi-rs/canvas", "tesseract.js"],
})
