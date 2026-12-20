import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  CONTRACT_SNAPSHOT_PATH,
  captureProxyContract,
  diffContractRecords,
} from "../scripts/proxy-contract-lock.mjs"
import * as mcp from "../src/index"

describe("Maskera HTTP Proxy immutable contract lock", () => {
  it("matches the frozen 42-case baseline contract across primary, second user, unauth, and bad-input paths", async () => {
    const expected = JSON.parse(readFileSync(CONTRACT_SNAPSHOT_PATH, "utf8")) as Record<
      string,
      unknown
    >
    const actual = await captureProxyContract(mcp)
    const diffs = diffContractRecords(expected, actual)
    expect(diffs).toEqual([])
  })
})
