import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  AGENT_SCENE,
  CODE_SCENE,
  HERO_POPUP_1X_HEIGHT,
  HERO_POPUP_1X_WIDTH,
  HERO_POPUP_HEIGHT,
  HERO_POPUP_WIDTH,
  HERO_SCENE,
  HERO_SCENE_1X_HEIGHT,
  HERO_SCENE_1X_WIDTH,
  HERO_SCENE_MOBILE_HEIGHT,
  HERO_SCENE_MOBILE_WIDTH,
  HERO_SCENE_WIDTH,
  heroPopup1xPath,
  heroPopupPath,
  heroScene1xPath,
  heroSceneMobilePath,
  heroScenePath,
  OG_SAMPLE,
  placeholderCount,
  restoreMap,
} from "../src/heroScenes"
import en from "../src/i18n/en.json"
import sv from "../src/i18n/sv.json"

/**
 * The browser scene is captured by maskera-extension `bun run capture:hero`.
 * A recapture can change the image's height (a prompt that wraps to another
 * line); the declared size then reserves the wrong space and the hero shifts
 * as it loads. These checks read the real files.
 */
const publicDir = resolve(__dirname, "..", "public")
const extensionScript = resolve(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "maskera-extension",
  "scripts",
  "e2e-browsers.ts",
)

/** Pixel size of a WebP (lossy VP8, lossless VP8L or extended VP8X). */
function webpSize(bytes: Buffer): { width: number; height: number } {
  expect(bytes.toString("ascii", 0, 4)).toBe("RIFF")
  expect(bytes.toString("ascii", 8, 12)).toBe("WEBP")
  const chunk = bytes.toString("ascii", 12, 16)
  if (chunk === "VP8 ") {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === "VP8L") {
    const bits = bytes.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === "VP8X") {
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
  }
  throw new Error(`unknown WebP chunk ${chunk}`)
}

function assetPath(url: string): string {
  return url.split("?")[0].slice(1)
}

describe("hero scene", () => {
  it("has its 2x and 1x captures at the declared sizes and leaves no unused captures behind", () => {
    const checks = [
      { url: heroScenePath(HERO_SCENE.id), width: HERO_SCENE_WIDTH, height: HERO_SCENE.height },
      {
        url: heroScene1xPath(HERO_SCENE.id),
        width: HERO_SCENE_1X_WIDTH,
        height: HERO_SCENE_1X_HEIGHT,
      },
      {
        url: heroSceneMobilePath(HERO_SCENE.id),
        width: HERO_SCENE_MOBILE_WIDTH,
        height: HERO_SCENE_MOBILE_HEIGHT,
      },
      { url: heroPopupPath(), width: HERO_POPUP_WIDTH, height: HERO_POPUP_HEIGHT },
      { url: heroPopup1xPath(), width: HERO_POPUP_1X_WIDTH, height: HERO_POPUP_1X_HEIGHT },
    ]
    for (const check of checks) {
      const file = resolve(publicDir, assetPath(check.url))
      expect(existsSync(file), file).toBe(true)
      expect(webpSize(readFileSync(file)), file).toEqual({
        width: check.width,
        height: check.height,
      })
    }
    const previews = readdirSync(resolve(publicDir, "hero"))
      .filter((name) => name.startsWith("extension-preview-"))
      .sort()
    expect(previews).toEqual([
      `extension-preview-${HERO_SCENE.id}-${HERO_SCENE_MOBILE_WIDTH}.webp`,
      `extension-preview-${HERO_SCENE.id}-${HERO_SCENE_1X_WIDTH}.webp`,
      `extension-preview-${HERO_SCENE.id}.webp`,
    ])
  })

  it("serves hero captures with a one-year immutable cache lifetime and content-hash query", () => {
    const vercel = JSON.parse(readFileSync(resolve(__dirname, "..", "vercel.json"), "utf8"))
    const heroHeader = vercel.headers
      .find((entry: { source: string }) => entry.source === "/hero/(.*)")
      ?.headers.find((header: { key: string }) => header.key === "Cache-Control")?.value
    expect(heroHeader).toBe("public, max-age=31536000, immutable")
    expect(heroScenePath(HERO_SCENE.id)).toMatch(/\?v=[0-9a-f]{8}$/)
    expect(heroPopupPath()).toMatch(/\?v=[0-9a-f]{8}$/)
  })

  it.runIf(existsSync(extensionScript))(
    "shows the same prompt and masked text as the extension capture",
    () => {
      const script = readFileSync(extensionScript, "utf8")
      expect(script).toContain(JSON.stringify(HERO_SCENE.prompt))
      expect(script).toContain(JSON.stringify(HERO_SCENE.masked))
    },
  )

  it("derives the restore key from each hero scene's prompt and masked form", () => {
    expect(restoreMap(HERO_SCENE.prompt, HERO_SCENE.masked)).toEqual({
      "[NAMN_1]": "Bo Ek",
      "[PERSONNUMMER_1]": "781101-2397",
      "[PLATS_1]": "Boden",
      "[NAMN_2]": "Liv Ek",
      "[TELEFON_1]": "070-174 06 12",
    })
    expect(placeholderCount(HERO_SCENE.masked)).toBe(5)

    expect(restoreMap(AGENT_SCENE.prompt, AGENT_SCENE.masked)).toEqual({
      "[NAMN_1]": "Bo Ek",
      "[PERSONNUMMER_1]": "781101-2397",
      "[PLATS_1]": "Boden",
      "[NAMN_2]": "Liv Ek",
      "[EPOST_1]": "liv.ek@example.com",
    })
    expect(placeholderCount(AGENT_SCENE.masked)).toBe(5)

    expect(restoreMap(CODE_SCENE.prompt, CODE_SCENE.masked)).toEqual({
      "[NAMN_1]": "Bo Ek",
      "[EPOST_1]": "bo.ek@example.com",
      "[TELEFON_1]": "070-174 06 12",
      "[BANKGIRO_1]": "991-2346",
    })
    expect(placeholderCount(CODE_SCENE.masked)).toBe(4)
  })

  it("replies only with placeholders the model was given", () => {
    for (const scene of [AGENT_SCENE, CODE_SCENE]) {
      const map = restoreMap(scene.prompt, scene.masked)
      const used = scene.reply.match(/\[[A-ZÅÄÖ_]+_\d+\]/g) ?? []
      expect(used.length).toBeGreaterThan(0)
      for (const token of used) expect(map).toHaveProperty([token])
    }
  })

  it("derives the restore key for the link-preview sample without guessing", () => {
    expect(restoreMap(OG_SAMPLE.prompt, OG_SAMPLE.masked)).toEqual({
      "[NAMN_1]": "Bo Ek",
      "[PERSONNUMMER_1]": "781101-2397",
      "[PLATS_1]": "Boden",
    })
    expect(placeholderCount(OG_SAMPLE.masked)).toBe(3)
  })

  it("refuses a masked text that does not match its prompt", () => {
    expect(() => restoreMap("Ring Bo.", "Mejla [NAMN_1].")).toThrow()
  })

  it("restores every context example on the site without guessing", () => {
    for (const copy of [sv, en]) {
      for (const example of copy.accuracy.contextExamples) {
        expect(() => restoreMap(example.input, example.masked), example.input).not.toThrow()
      }
    }
  })

  it("refuses placeholders that line up with the prompt in more than one way", () => {
    expect(() =>
      restoreMap("Bo Ek 781101-2397 i Boden.", "[NAMN_1] [PERSONNUMMER_1] i [PLATS_1]."),
    ).toThrow(/more than one way/)
    expect(
      restoreMap("Bo Ek (781101-2397) i Boden.", "[NAMN_1] ([PERSONNUMMER_1]) i [PLATS_1]."),
    ).toEqual({
      "[NAMN_1]": "Bo Ek",
      "[PERSONNUMMER_1]": "781101-2397",
      "[PLATS_1]": "Boden",
    })
  })
})
