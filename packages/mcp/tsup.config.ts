import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { defineConfig } from "tsup"

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string
}

/** When the code or version last changed, so that other commits build the same files. Empty outside git. */
function committedAt(): string {
  try {
    return execFileSync("git", ["log", "-1", "--format=%cI", "--", "src", "package.json"], {
      cwd: new URL(".", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return ""
  }
}

const DEFINE = {
  __MASKERA_MCP_COMMITTED_AT__: JSON.stringify(committedAt()),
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
