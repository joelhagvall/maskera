// src/site-headers.ts carries a sha256 for each inline script that
// scripts/prerender.mjs puts into every page: public/theme-init.js (theme
// before first paint), public/main-loader.js (starts the app bundle after
// the first frame) and public/speculation-rules.json. If any file changes
// without updating its hash, the CSP silently blocks it.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { CONTENT_SECURITY_POLICY } from "../src/site-headers.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const INLINE_SCRIPTS = ["theme-init.js", "main-loader.js", "speculation-rules.json"]

let ok = true
for (const name of INLINE_SCRIPTS) {
  const source = readFileSync(`${root}/public/${name}`, "utf8")
  const expected = `sha256-${createHash("sha256").update(source).digest("base64")}`
  if (!CONTENT_SECURITY_POLICY.includes(`'${expected}'`)) {
    console.error(`src/site-headers.ts script-src is missing '${expected}'`)
    console.error(`public/${name} changed: update the hash in the CSP to match.`)
    ok = false
  }
}
if (!ok) process.exit(1)

console.log("inline script CSP hashes match")
