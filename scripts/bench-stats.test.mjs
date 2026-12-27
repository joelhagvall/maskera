import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  bootstrapMedianDifference,
  evaluateLoadWarnings,
  median,
  sampleMachineLoad,
} from "./bench-stats.mjs"

describe("bench-stats deterministic bootstrap CI and load checks", () => {
  it("computes exact medians and reproducible seeded bootstrap CIs", () => {
    assert.equal(median([3, 1, 2]), 2)
    assert.equal(median([10, 2, 4, 8]), 6)

    const base = [100, 102, 99, 101, 100, 103]
    const faster = [50, 51, 49, 52, 50, 48]
    const r1 = bootstrapMedianDifference(base, faster, { seed: 7, iterations: 500 })
    const r2 = bootstrapMedianDifference(base, faster, { seed: 7, iterations: 500 })
    assert.deepEqual(r1, r2)
    assert.equal(r1.significant, true)
    assert.equal(r1.direction, "faster")
    assert.ok(r1.ciHighMs < 0)

    const noisy = bootstrapMedianDifference([100, 105, 95, 102], [101, 98, 104, 97], {
      seed: 7,
      iterations: 500,
    })
    assert.equal(noisy.significant, false)
    assert.equal(noisy.direction, "noise")
  })

  it("samples machine load and warns when load per core exceeds threshold", () => {
    const quiet = sampleMachineLoad({ loadavg: [1.2, 1.0, 0.8], cores: 8 })
    assert.equal(quiet.loadPerCore, 0.15)
    assert.deepEqual(evaluateLoadWarnings(quiet), [])

    const busy = sampleMachineLoad({ loadavg: [7.2, 6.0, 4.0], cores: 8 })
    assert.equal(busy.loadPerCore, 0.9)
    const warnings = evaluateLoadWarnings(busy)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /Elevated host load/)
  })
})
