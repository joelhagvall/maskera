// The independent Swedish benchmark, read straight from the result file the
// bench scripts write (bench/independent/score.mjs), so no number on the site
// is typed by hand. docs/benchmark-release.json pins that file's checksum.

import extendedBench from "../../../docs/benchmark-extended-v28.json"
import bench from "../../../docs/benchmark-independent-v28.json"
import release from "../../../docs/benchmark-release.json"
import products from "../../../docs/benchmark-swedish-products-v20.json"
import { activeLocale } from "./i18n"

export const SYSTEMS = [
  "maskera",
  "presidio-c-kb-bert-hbg",
  "presidio-d-combined",
  "presidio-b-spacy-se",
  "gliner-nvidia-pii",
  "gliner-multi-pii",
  "swedish-pii",
  "openai-privacy-filter",
] as const
export type SystemId = (typeof SYSTEMS)[number]

export const CLOUD_SYSTEMS = ["maskera", "azure-pii-ner", "azure-pii"] as const
export type CloudSystemId = (typeof CLOUD_SYSTEMS)[number]

export const PRESIDIO_SYSTEMS = [
  "maskera",
  "presidio-a-spacy",
  "presidio-b-spacy-se",
  "presidio-c-kb-bert-hbg",
  "presidio-d-combined",
] as const
export type PresidioCompareId = (typeof PRESIDIO_SYSTEMS)[number]
export type AnySystemId = SystemId | PresidioCompareId

/** The share-hidden cells, in the order the page shows them. */
export const COVERAGE_CELLS = ["names", "namesLowercase", "places", "addresses"] as const
export type CoverageCell = (typeof COVERAGE_CELLS)[number]

export interface Coverage {
  masked: number
  total: number
  maskedPct: number
  tp?: number
  fp?: number
  fn?: number
  precisionPct?: number
  recallPct?: number
  f1Pct?: number
}
export interface OverMasking {
  sentences: number
  withDetection: number
  pct: number
}
export interface EntityScore {
  entities: number
  masked: number
  tp: number
  fp: number
  fn: number
  precisionPct: number
  recallPct: number
  f1Pct: number
  maskedRecallPct: number
}
export interface Suc3Run {
  texts: number
  byType: Record<"PER" | "LOC" | "ORG", EntityScore>
  clean: {
    sentences: number
    withDetection: number
    withDetectionPct: number
    spans: number
  } | null
}
export interface SystemMeta {
  modelSize?: { bytes: number; sizeMb: number }
  latency?: {
    sampleTexts: number
    sampleSeed: string
    meanMs: number | null
    medianMs: number | null
    p95Ms: number | null
    textsPerSec: number | null
  }
}
export type SystemSummary = Record<CoverageCell, Coverage | null> & {
  overMasking: OverMasking | null
  byEntity?: Record<string, Coverage | null>
}

export const summary = {
  ...bench.summary,
  "gliner-nvidia-pii": extendedBench.full["gliner-nvidia-pii"],
  "gliner-multi-pii": extendedBench.full["gliner-multi-pii"],
} as unknown as Record<AnySystemId, SystemSummary>
export const cloudSummary = extendedBench.matched as unknown as Record<CloudSystemId, SystemSummary>
export const suc3 = bench.suc3 as unknown as Record<
  AnySystemId,
  { cased: Suc3Run | null; lower: Suc3Run | null }
>
const extendedMetas = extendedBench.metas as Record<
  string,
  {
    modelDiskMb?: number
    cpuLatency?: { meanMs: number; p50Ms: number; p95Ms: number; sampleSize: number }
  }
>
export const systemMeta = {
  ...(bench.systemMeta ?? {}),
  "gliner-nvidia-pii": {
    modelSize: { bytes: 0, sizeMb: extendedMetas["gliner-nvidia-pii"]?.modelDiskMb ?? 0 },
    latency: {
      sampleTexts: extendedMetas["gliner-nvidia-pii"]?.cpuLatency?.sampleSize ?? 400,
      sampleSeed: "seed42",
      meanMs: extendedMetas["gliner-nvidia-pii"]?.cpuLatency?.meanMs ?? null,
      medianMs: extendedMetas["gliner-nvidia-pii"]?.cpuLatency?.p50Ms ?? null,
      p95Ms: extendedMetas["gliner-nvidia-pii"]?.cpuLatency?.p95Ms ?? null,
      textsPerSec: null,
    },
  },
  "gliner-multi-pii": {
    modelSize: { bytes: 0, sizeMb: extendedMetas["gliner-multi-pii"]?.modelDiskMb ?? 0 },
    latency: {
      sampleTexts: extendedMetas["gliner-multi-pii"]?.cpuLatency?.sampleSize ?? 400,
      sampleSeed: "seed42",
      meanMs: extendedMetas["gliner-multi-pii"]?.cpuLatency?.meanMs ?? null,
      medianMs: extendedMetas["gliner-multi-pii"]?.cpuLatency?.p50Ms ?? null,
      p95Ms: extendedMetas["gliner-multi-pii"]?.cpuLatency?.p95Ms ?? null,
      textsPerSec: null,
    },
  },
} as unknown as Partial<Record<AnySystemId, SystemMeta>>

/** Download/disk size per system: measured meta first, then legacy product table. */
const LEGACY_PRODUCT_IDS: Partial<Record<AnySystemId, string>> = {
  "swedish-pii": "swedish-pii",
  "openai-privacy-filter": "openai-privacy-filter",
}
export function sizeMb(system: AnySystemId): number {
  if (system === "maskera") return release.artifact.bytes / 1e6
  const measured = systemMeta[system]?.modelSize?.sizeMb
  if (typeof measured === "number") return measured
  const legacyId = LEGACY_PRODUCT_IDS[system]
  const row = legacyId ? products.systems.find((s) => s.id === legacyId) : undefined
  if (!row?.sizeMb) throw new Error(`no measured size for ${system}`)
  return row.sizeMb
}

export function latencyMs(system: AnySystemId): number | null {
  const mean = systemMeta[system]?.latency?.meanMs
  return typeof mean === "number" ? mean : null
}

export function formatPct(pct: number): string {
  const fixed = pct.toFixed(1)
  return activeLocale === "sv" ? `${fixed.replace(".", ",")} %` : `${fixed}%`
}

export function formatMs(ms: number): string {
  const fixed = ms.toFixed(1)
  return activeLocale === "sv" ? `${fixed.replace(".", ",")} ms` : `${fixed} ms`
}

export function formatCount(n: number): string {
  return n.toLocaleString(activeLocale === "sv" ? "sv-SE" : "en-GB")
}

export function formatMb(mb: number): string {
  return `${Math.round(mb)} MB`
}
