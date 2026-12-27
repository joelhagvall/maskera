import type { Plugin, PluginOption, ViteDevServer } from "vite"
import { describe, expect, it } from "vitest"
import viteConfig from "../vite.config"

type Middleware = (req: { url: string }, res: FakeResponse, next: () => void) => void

interface FakeResponse {
  headers: Record<string, string>
  setHeader(key: string, value: string): void
  on(): FakeResponse
  once(): FakeResponse
  emit(): boolean
  write(): boolean
  end(): void
}

function ortPlugin(): Plugin {
  const flattenPlugins = (items: readonly PluginOption[]): PluginOption[] =>
    items.flatMap((item) => (Array.isArray(item) ? flattenPlugins(item) : [item]))
  const plugins = flattenPlugins(viteConfig.plugins ?? [])
  const plugin = plugins.find(
    (p): p is Plugin =>
      typeof p === "object" && p !== null && "name" in p && p.name === "serve-ort-in-dev",
  )
  if (!plugin) throw new Error("serve-ort-in-dev plugin missing from vite.config.ts")
  return plugin
}

describe("dev server /ort middleware", () => {
  // ORT spawns pthread workers from the same .mjs it imports; under COEP
  // require-corp Chrome blocks a worker script without COEP, and the model
  // never leaves "starting" on the dev server.
  it("sends the dev server's COOP/COEP headers with ORT files", () => {
    let middleware: Middleware | undefined
    const server = {
      config: { server: viteConfig.server },
      middlewares: {
        use: (_path: string, fn: Middleware) => {
          middleware = fn
        },
      },
    } as unknown as ViteDevServer
    const hook = ortPlugin().configureServer
    if (typeof hook !== "function") throw new Error("configureServer must be a function")
    hook.call({} as never, server)
    if (!middleware) throw new Error("no /ort middleware registered")

    const res: FakeResponse = {
      headers: {},
      setHeader(key, value) {
        this.headers[key.toLowerCase()] = value
      },
      on: () => res,
      once: () => res,
      emit: () => true,
      write: () => true,
      end: () => {},
    }
    let passed = false
    middleware({ url: "/ort-wasm-simd-threaded.asyncify.mjs?import" }, res, () => {
      passed = true
    })

    expect(passed).toBe(false)
    expect(res.headers["content-type"]).toBe("text/javascript")
    expect(res.headers["cross-origin-embedder-policy"]).toBe("require-corp")
    expect(res.headers["cross-origin-opener-policy"]).toBe("same-origin")
  })
})
