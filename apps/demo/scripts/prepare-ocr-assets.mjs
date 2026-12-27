#!/usr/bin/env node
/**
 * Stages self-hosted Tesseract OCR WASM runtime + Swedish/English traineddata
 * into `apps/demo/public/ocr/` so screenshot and scanned-PDF OCR runs 100%
 * locally from same-origin with zero external network requests.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const demoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const filesRequire = createRequire(resolve(demoRoot, "../../packages/files/package.json"))
const tesseractPkgDir = dirname(filesRequire.resolve("tesseract.js/package.json"))
const tesseractCoreDir = dirname(
  createRequire(join(tesseractPkgDir, "package.json")).resolve("tesseract.js-core/package.json"),
)
const sweDataPath = filesRequire.resolve("@tesseract.js-data/swe/4.0.0_best_int/swe.traineddata.gz")
const engDataPath = filesRequire.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz")
const ocrDest = join(demoRoot, "public/ocr")

rmSync(ocrDest, { recursive: true, force: true })
mkdirSync(ocrDest, { recursive: true })
copyFileSync(join(tesseractPkgDir, "dist", "worker.min.js"), join(ocrDest, "worker.min.js"))
const workerLicenseSrc = join(tesseractPkgDir, "dist", "worker.min.js.LICENSE.txt")
if (existsSync(workerLicenseSrc)) {
  copyFileSync(workerLicenseSrc, join(ocrDest, "worker.min.js.LICENSE.txt"))
}
copyFileSync(
  join(tesseractCoreDir, "tesseract-core-simd-lstm.wasm.js"),
  join(ocrDest, "tesseract-core-simd-lstm.wasm.js"),
)
copyFileSync(sweDataPath, join(ocrDest, "swe.traineddata.gz"))
copyFileSync(engDataPath, join(ocrDest, "eng.traineddata.gz"))
console.log(`ocr runtime ready in ${ocrDest}`)
