import { describe, expect, it } from "vitest"
import modelMeta from "../src/model-meta.json"
import {
  cacheControlForPath,
  IMMUTABLE_CACHE_CONTROL,
  MODEL_PATH_PREFIX,
  renderCloudflareHeadersFile,
} from "../src/site-headers"

describe("model deployment metadata", () => {
  it("keeps the immutable cache route on the current model directory", () => {
    expect(MODEL_PATH_PREFIX).toBe(`/models/${modelMeta.directory}/`)
    expect(cacheControlForPath(`/models/${modelMeta.directory}/onnx/model_q4.onnx`)).toBe(
      IMMUTABLE_CACHE_CONTROL,
    )
    const headersFile = renderCloudflareHeadersFile()
    expect(headersFile).toContain(
      `/models/${modelMeta.directory}/*\n  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
    )
  })
})
