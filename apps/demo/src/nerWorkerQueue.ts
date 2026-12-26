export type WorkerJobPriority = "user" | "rpc" | "prewarm"

export interface InferenceQueueJob {
  readonly id: number
  readonly text: string
  readonly priority: WorkerJobPriority
}

const PRIORITY_RANK: Record<WorkerJobPriority, number> = {
  user: 0,
  rpc: 1,
  prewarm: 2,
}

/**
 * Serialized priority queue for NER worker inference.
 * - Runs at most one inference at a time (prevents ORT session contention).
 * - Prioritizes "user" > "rpc" > "prewarm".
 * - Coalesces stale queued "user" jobs so only the latest user edit runs.
 * - `cancel` drops a queued job, or aborts the signal of the running one.
 */
export function createInferenceQueue(options: {
  run: (job: InferenceQueueJob, signal: AbortSignal) => Promise<void>
  onDropped?: (job: InferenceQueueJob) => void
}) {
  const pending: InferenceQueueJob[] = []
  let active: { readonly id: number; readonly abort: AbortController } | null = null

  function insertByPriority(job: InferenceQueueJob) {
    const rank = PRIORITY_RANK[job.priority]
    let idx = pending.length
    while (idx > 0 && PRIORITY_RANK[pending[idx - 1].priority] > rank) {
      idx -= 1
    }
    pending.splice(idx, 0, job)
  }

  async function drain() {
    if (active) return
    try {
      for (let next = pending.shift(); next; next = pending.shift()) {
        active = { id: next.id, abort: new AbortController() }
        await options.run(next, active.abort.signal)
      }
    } finally {
      active = null
    }
  }

  function enqueue(job: InferenceQueueJob) {
    if (job.priority === "user") {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].priority === "user") {
          const [stale] = pending.splice(i, 1)
          options.onDropped?.(stale)
        }
      }
    }
    insertByPriority(job)
    void drain()
  }

  function cancel(id: number) {
    if (active?.id === id) {
      active.abort.abort()
      return
    }
    const queued = pending.findIndex((job) => job.id === id)
    if (queued < 0) return
    const [dropped] = pending.splice(queued, 1)
    options.onDropped?.(dropped)
  }

  return {
    enqueue,
    cancel,
    pendingCount: () => pending.length,
    isActive: () => active !== null,
  }
}
