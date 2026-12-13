import type { ElicitationRequest, ElicitationResponse, JsonRpcResponse } from "./server"
import { MAX_BODY_BYTES, MessageBuffer, parseBoundedJson } from "./wire"

export type StdioTransportPhase = "open" | "closed"

const MAX_QUEUED_BYTES = MAX_BODY_BYTES
const MAX_QUEUED_FRAMES = 64
const MAX_QUEUED_NODES = 400_000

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
  /** Wait for a slow output stream before dispatching the next frame. */
  drain?: () => Promise<void>
}

export interface StdioMcpTransport {
  readonly phase: StdioTransportPhase
  requestElicitation(req: ElicitationRequest): Promise<ElicitationResponse>
  handleLine(line: string, handleMessage: (raw: unknown) => Promise<JsonRpcResponse | null>): void
  close(): void
  whenIdle(): Promise<void>
}

function parseElicitationResponse(resp: {
  jsonrpc?: unknown
  result?: unknown
  error?: { message?: string }
}): ElicitationResponse {
  if (resp.jsonrpc !== "2.0" || "error" in resp || !("result" in resp)) return { action: "cancel" }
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
  let queued = 0
  let bytes = 0
  let nodes = 0

  function close() {
    if (state.phase === "closed") return
    const { pending } = state
    state = { phase: "closed" }
    for (const resolve of pending.values()) resolve({ action: "cancel" })
    pending.clear()
  }

  function overflow() {
    close()
    options.writeStderr("[maskera-mcp] stdio input limit exceeded\n")
  }

  function enqueue(size: number, cost: number, run: () => void | Promise<void>) {
    if (
      queued >= MAX_QUEUED_FRAMES ||
      bytes + size > MAX_QUEUED_BYTES ||
      nodes + cost > MAX_QUEUED_NODES
    ) {
      overflow()
      return
    }
    queued++
    bytes += size
    nodes += cost
    chain = chain.then(async () => {
      try {
        await run()
        if (options.drain) await options.drain()
      } catch {
        close()
        options.writeStderr("[maskera-mcp] output unavailable\n")
      } finally {
        queued--
        bytes -= size
        nodes -= cost
      }
    })
  }

  return {
    get phase(): StdioTransportPhase {
      return state.phase
    },

    requestElicitation(req: ElicitationRequest): Promise<ElicitationResponse> {
      if (state.phase === "closed" || state.pending.size >= MAX_QUEUED_FRAMES) {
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
      const size = Buffer.byteLength(line)
      if (size > MAX_QUEUED_BYTES) {
        overflow()
        return
      }
      if (!line.trim()) return

      let parsed: unknown
      let cost = 0
      try {
        parsed = parseBoundedJson(line, (count) => {
          cost = count
        })
      } catch {
        for (const resolve of state.pending.values()) resolve({ action: "cancel" })
        state.pending.clear()
        enqueue(size, cost, () => {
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
        const resp = parsed as {
          jsonrpc?: unknown
          id: string
          result?: unknown
          error?: { message?: string }
        }
        const resolvePending = state.pending.get(resp.id)
        if (resolvePending) {
          state.pending.delete(resp.id)
          resolvePending(parseElicitationResponse(resp))
          return
        }
      }

      enqueue(size, cost, async () => {
        try {
          const response = await handleMessage(parsed)
          if (response) {
            options.writeStdout(`${JSON.stringify(response)}\n`)
          }
        } catch {
          options.writeStderr("[maskera-mcp] internal error\n")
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

    close,

    whenIdle(): Promise<void> {
      return chain
    },
  }
}

/** Frame raw bytes before decoding. A stream of short chunks must not keep an
 * unbounded list of buffers alive. UTF-8 failure or overflow closes the
 * channel, cancels elicitations and never dispatches a prefix or suffix. */
export async function consumeStdio(
  input: AsyncIterable<Uint8Array>,
  transport: StdioMcpTransport,
  handleMessage: (raw: unknown) => Promise<JsonRpcResponse | null>,
): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const message = new MessageBuffer()

  function dispatch() {
    const raw = message.view()
    if (!raw.length) return
    const line = decoder.decode(raw)
    message.clear()
    transport.handleLine(line, handleMessage)
    if (transport.phase !== "open") throw new Error("STDIO_CLOSED")
  }

  try {
    for await (const chunk of input) {
      let start = 0
      while (start < chunk.byteLength) {
        const nl = chunk.indexOf(10, start)
        const end = nl === -1 ? chunk.byteLength : nl
        message.append(chunk.subarray(start, end))
        if (nl !== -1) dispatch()
        start = end + 1
      }
    }
    dispatch()
  } finally {
    transport.close()
    await transport.whenIdle()
  }
}
