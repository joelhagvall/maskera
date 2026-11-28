import type { ElicitationRequest, ElicitationResponse, JsonRpcResponse } from "./server"

export type StdioTransportPhase = "open" | "closed"

type PendingElicitation = (value: ElicitationResponse) => void

type StdioTransportState =
  | {
      phase: "open"
      nextServerReqId: number
      pending: Map<string, PendingElicitation>
    }
  | { phase: "closed" }

export interface StdioMcpTransportOptions {
  writeStdout: (line: string) => void
  writeStderr: (line: string) => void
}

export interface StdioMcpTransport {
  readonly phase: StdioTransportPhase
  requestElicitation(req: ElicitationRequest): Promise<ElicitationResponse>
  handleLine(line: string, handleMessage: (raw: unknown) => Promise<JsonRpcResponse | null>): void
  close(): void
  whenIdle(): Promise<void>
}

function parseElicitationResponse(resp: {
  result?: unknown
  error?: { message?: string }
}): ElicitationResponse {
  if (resp.error) return { action: "cancel" }
  const resultObj =
    resp.result && typeof resp.result === "object" ? (resp.result as Record<string, unknown>) : {}
  const action =
    resultObj.action === "accept" || resultObj.action === "decline" || resultObj.action === "cancel"
      ? resultObj.action
      : "cancel"
  const content =
    resultObj.content && typeof resultObj.content === "object" && !Array.isArray(resultObj.content)
      ? (resultObj.content as Record<string, unknown>)
      : undefined
  return { action, content }
}

/**
 * Explicit open/closed state machine for stdio JSON-RPC framing with
 * bidirectional server-initiated `elicitation/create` requests.
 *
 * Responses to server-initiated elicitations resolve outside the sequential
 * request chain so in-flight tool calls never deadlock, and closing stdin
 * cancels both pending and any subsequent elicitation requests immediately
 * instead of hanging the process.
 */
export function createStdioMcpTransport(options: StdioMcpTransportOptions): StdioMcpTransport {
  let state: StdioTransportState = {
    phase: "open",
    nextServerReqId: 1,
    pending: new Map(),
  }
  let chain: Promise<void> = Promise.resolve()

  return {
    get phase(): StdioTransportPhase {
      return state.phase
    },

    requestElicitation(req: ElicitationRequest): Promise<ElicitationResponse> {
      if (state.phase === "closed") {
        return Promise.resolve({ action: "cancel" })
      }
      const id = `maskera_elicit_${state.nextServerReqId++}`
      const pending = state.pending
      return new Promise<ElicitationResponse>((resolveReq) => {
        pending.set(id, resolveReq)
        options.writeStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "elicitation/create",
            params: req,
          })}\n`,
        )
      })
    },

    handleLine(
      line: string,
      handleMessage: (raw: unknown) => Promise<JsonRpcResponse | null>,
    ): void {
      if (state.phase === "closed") return
      const trimmed = line.trim()
      if (!trimmed) return

      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        chain = chain.then(() => {
          options.writeStdout(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            })}\n`,
          )
        })
        return
      }

      // Handle responses to server-initiated requests (such as elicitation/create)
      // immediately outside the request chain so in-flight calls never deadlock.
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        !("method" in parsed) &&
        typeof (parsed as { id?: unknown }).id === "string"
      ) {
        const resp = parsed as { id: string; result?: unknown; error?: { message?: string } }
        const resolvePending = state.pending.get(resp.id)
        if (resolvePending) {
          state.pending.delete(resp.id)
          resolvePending(parseElicitationResponse(resp))
          return
        }
      }

      chain = chain.then(async () => {
        try {
          const response = await handleMessage(parsed)
          if (response) {
            options.writeStdout(`${JSON.stringify(response)}\n`)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          options.writeStderr(`[maskera-mcp] internal error: ${message}\n`)
          const maybeId =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as { id?: unknown }).id
              : undefined
          if (typeof maybeId === "string" || typeof maybeId === "number" || maybeId === null) {
            options.writeStdout(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: maybeId,
                error: { code: -32603, message: "Internal error" },
              })}\n`,
            )
          }
        }
      })
    },

    close(): void {
      if (state.phase === "closed") return
      const pendingResolvers = [...state.pending.values()]
      state.pending.clear()
      state = { phase: "closed" }
      for (const resolvePending of pendingResolvers) {
        resolvePending({ action: "cancel" })
      }
    },

    whenIdle(): Promise<void> {
      return chain
    },
  }
}
