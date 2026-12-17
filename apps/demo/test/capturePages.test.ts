import { describe, expect, it } from "vitest"
import {
  chromiumLaunchOptions,
  diffPageMetrics,
  onlyPaths,
  VIEWPORTS,
} from "../scripts/capture-pages.mjs"

describe("capture-pages --only", () => {
  const paths = ["/", "/utvecklare", "/tjanster"]

  it("keeps every page when --only is empty", () => {
    expect(onlyPaths(paths, "")).toEqual(paths)
  })

  it("keeps just the listed pages, in sitemap order", () => {
    expect(onlyPaths(paths, "/tjanster, /utvecklare")).toEqual(["/utvecklare", "/tjanster"])
  })

  it("refuses a path the sitemap does not have instead of shooting nothing", () => {
    expect(() => onlyPaths(paths, "/developers")).toThrow("/developers")
    expect(() => onlyPaths(paths, "/en/security")).toThrow("English pages need --lang=en")
  })

  it("sends a mobile userAgent for the mobile viewport so theme-init renders phone CTAs", () => {
    const mobile = VIEWPORTS.find((vp) => vp.id === "mobile")
    expect(mobile?.isMobile).toBe(true)
    expect(mobile?.userAgent).toMatch(/iPhone|Android|Mobile/i)
  })
})

describe("capture-pages diffPageMetrics baseline comparison", () => {
  const base = [
    {
      viewport: "desktop",
      theme: "light",
      path: "/",
      h1: "48px",
      rail: { left: 1000, right: 1220, top: 200 },
      height: 2000,
      overflowX: 0,
      consoleErrors: [],
    },
    {
      viewport: "mobile",
      theme: "light",
      path: "/tjanster",
      h1: "32px",
      rail: null,
      height: 1800,
      overflowX: 0,
      consoleErrors: [],
    },
  ]

  it("passes cleanly with >0 checked witnesses when metrics stay within tolerance", () => {
    const current = [
      { ...base[0], height: 2050, rail: { left: 1002, right: 1220, top: 200 } },
      { ...base[1], height: 1815 },
    ]
    const diff = diffPageMetrics(base, current)
    expect(diff.checkedCount).toBe(2)
    expect(diff.regressions).toEqual([])
  })

  it("rejects empty baseline or empty current non-vacuously", () => {
    expect(diffPageMetrics([], base).regressions).toHaveLength(1)
    expect(diffPageMetrics(base, []).regressions).toHaveLength(1)
  })

  it("flags h1 size change, toc-rail drift, height drift, and missing routes", () => {
    const drifted = [
      {
        ...base[0],
        h1: "40px",
        rail: { left: 1020, right: 1220, top: 200 },
        height: 2400,
      },
    ]
    const fullDiff = diffPageMetrics(base, drifted, { partial: false })
    expect(fullDiff.checkedCount).toBe(1)
    expect(fullDiff.regressions.map((r) => r.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("h1 fontSize changed"),
        expect.stringContaining("toc-rail.left shifted"),
        expect.stringContaining("height drifted"),
        expect.stringContaining("baseline page missing"),
      ]),
    )

    // Partial (--only) checks only the captured route without flagging uncaptured baseline entries
    const partialDiff = diffPageMetrics(base, [base[0]], { partial: true })
    expect(partialDiff.checkedCount).toBe(1)
    expect(partialDiff.regressions).toEqual([])
  })
})

describe("capture-pages chromiumLaunchOptions", () => {
  it("uses DEMO_E2E_CHROME_BIN, CHROME_PATH, or PUPPETEER_EXECUTABLE_PATH when set", () => {
    expect(
      chromiumLaunchOptions({
        DEMO_E2E_CHROME_BIN: "/opt/chrome-a",
        CHROME_PATH: "/opt/chrome-b",
        PUPPETEER_EXECUTABLE_PATH: "/opt/chrome-c",
      }),
    ).toEqual({
      executablePath: "/opt/chrome-a",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    })

    expect(
      chromiumLaunchOptions({
        CHROME_PATH: " /opt/chrome-b ",
        PUPPETEER_EXECUTABLE_PATH: "/opt/chrome-c",
      }),
    ).toEqual({
      executablePath: "/opt/chrome-b",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    })

    expect(
      chromiumLaunchOptions({
        PUPPETEER_EXECUTABLE_PATH: "/opt/chrome-c",
      }),
    ).toEqual({
      executablePath: "/opt/chrome-c",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    })
  })

  it("returns empty options when no Chrome binary env var is configured", () => {
    expect(chromiumLaunchOptions({})).toEqual({})
    expect(chromiumLaunchOptions({ DEMO_E2E_CHROME_BIN: "   " })).toEqual({})
  })
})
