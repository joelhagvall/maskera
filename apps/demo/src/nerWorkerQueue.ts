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
 */
export function createInferenceQueue(options: {
  run: (job: InferenceQueueJob) => Promise<void>
  onDropped?: (job: InferenceQueueJob) => void
}) {
  const pending: InferenceQueueJob[] = []
  let active = false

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
    active = true
    try {
      while (pending.length > 0) {
        const next = pending.shift()
        if (!next) break
        await options.run(next)
      }
    } finally {
      active = false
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

  return {
    enqueue,
    pendingCount: () => pending.length,
    isActive: () => active,
  }
}
