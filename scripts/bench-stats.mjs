import os from "node:os"

/** Deterministic Mulberry32 PRNG for reproducible bootstrap confidence intervals. */
export function createMulberry32(seed = 42) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000
  }
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("median() requires a non-empty numeric array.")
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function round(n, digits = 3) {
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}

/**
 * Computes a deterministic bootstrap confidence interval for the difference
 * between current and baseline medians (`current - baseline`).
 * Negative `diffMs` means faster; `significant` is true only when 0 lies
 * strictly outside `[ciLowMs, ciHighMs]`.
 */
export function bootstrapMedianDifference(baselineSamples, currentSamples, options = {}) {
  const baseline = baselineSamples.filter((v) => typeof v === "number" && Number.isFinite(v))
  const current = currentSamples.filter((v) => typeof v === "number" && Number.isFinite(v))
  if (baseline.length === 0 || current.length === 0) {
    throw new Error("bootstrapMedianDifference() requires non-empty baseline and current samples.")
  }

  const iterations = Math.max(100, options.iterations ?? 2000)
  const seed = options.seed ?? 42
  const alpha = options.alpha ?? 0.05
  const rng = createMulberry32(seed)

  const baselineMedian = median(baseline)
  const currentMedian = median(current)
  const diffMs = currentMedian - baselineMedian
  const ratio = currentMedian > 0 ? baselineMedian / currentMedian : Number.POSITIVE_INFINITY

  const diffs = new Array(iterations)
  const sampleBase = new Array(baseline.length)
  const sampleCurr = new Array(current.length)

  for (let i = 0; i < iterations; i += 1) {
    for (let b = 0; b < baseline.length; b += 1) {
      sampleBase[b] = baseline[Math.floor(rng() * baseline.length)]
    }
    for (let c = 0; c < current.length; c += 1) {
      sampleCurr[c] = current[Math.floor(rng() * current.length)]
    }
    diffs[i] = median(sampleCurr) - median(sampleBase)
  }

  diffs.sort((a, b) => a - b)
  const lowIdx = Math.max(0, Math.floor((alpha / 2) * iterations))
  const highIdx = Math.min(iterations - 1, Math.floor((1 - alpha / 2) * iterations))
  const ciLowMs = diffs[lowIdx]
  const ciHighMs = diffs[highIdx]
  const significant = ciHighMs < 0 || ciLowMs > 0
  const direction = !significant ? "noise" : diffMs < 0 ? "faster" : "slower"

  return {
    baselineMedian: round(baselineMedian),
    currentMedian: round(currentMedian),
    diffMs: round(diffMs),
    ratio: Number.isFinite(ratio) ? round(ratio, 3) : null,
    ciLowMs: round(ciLowMs),
    ciHighMs: round(ciHighMs),
    significant,
    direction,
    iterations,
    seed,
  }
}

/**
 * Samples host 1/5/15-minute load averages normalized by logical CPU cores.
 */
export function sampleMachineLoad(options = {}) {
  const load = options.loadavg ?? os.loadavg()
  const cores = Math.max(1, options.cores ?? os.cpus().length)
  const load1 = round(load[0] ?? 0, 2)
  const load5 = round(load[1] ?? 0, 2)
  const load15 = round(load[2] ?? 0, 2)
  return {
    load1,
    load5,
    load15,
    cores,
    loadPerCore: round(load1 / cores, 2),
  }
}

/**
 * Returns human-readable warnings when background CPU load is high enough to
 * distort microbenchmark timings.
 */
export function evaluateLoadWarnings(loadSample, options = {}) {
  const thresholdPerCore = options.thresholdPerCore ?? 0.75
  const warnings = []
  if (loadSample.loadPerCore >= thresholdPerCore) {
    warnings.push(
      `Elevated host load during benchmark (1m load ${loadSample.load1} across ${loadSample.cores} cores = ${loadSample.loadPerCore}/core; threshold ${thresholdPerCore}). Results may be noisy.`,
    )
  }
  return warnings
}
