/**
 * Minimal ambient declaration of the slice of `@huggingface/transformers`
 * we use, so this package type-checks and builds even when the (optional,
 * heavy) peer dependency isn't installed. At runtime we dynamic-import it.
 */
declare module "@huggingface/transformers" {
  export interface TokenClassificationSingle {
    entity_group?: string
    entity?: string
    score: number
    index?: number
    word: string
    start?: number | null
    end?: number | null
  }

  export interface TokenClassificationOptions {
    aggregation_strategy?: "none" | "first" | "average" | "max" | "simple"
  }

  export type TokenClassificationPipeline = (
    text: string,
    options?: TokenClassificationOptions,
  ) => Promise<TokenClassificationSingle[]>

  export interface TensorLike {
    readonly dims: number[]
    readonly data: Float32Array | BigInt64Array | Int32Array
    dispose?: () => void
  }

  export class Tensor implements TensorLike {
    constructor(type: string, data: BigInt64Array | Float32Array | Int32Array, dims: number[])
    readonly dims: number[]
    readonly data: Float32Array | BigInt64Array | Int32Array
    dispose?: () => void
  }

  export interface PipelineOptions {
    dtype?: string
    device?: "wasm" | "webgpu" | "cpu" | "auto"
    cache_dir?: string
    revision?: string
    local_files_only?: boolean
    session_options?: Record<string, unknown>
    progress_callback?: (progress: unknown) => void
  }

  export function pipeline(
    task: "token-classification",
    model?: string,
    options?: PipelineOptions,
  ): Promise<TokenClassificationPipeline>

  export const env: {
    version?: string
    localModelPath?: string
    allowRemoteModels?: boolean
    allowLocalModels?: boolean
    cacheDir?: string
    [key: string]: unknown
  }
}
