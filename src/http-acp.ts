import {
  client as createClientApp,
  ndJsonStream,
  type Stream,
  type UpdateSessionNotification
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type { Context } from "@deepseek-ai/cordis"

import * as Bridge from "./bridge.ts"
import { SessionError, type ChatCallback, type ChatMessage } from "./http.ts"

type Update = UpdateSessionNotification["update"] & { state?: string; stopReason?: string }
type Listener = (update: Update) => void

/** Mount one bridge and multiplex independent HTTP requests over its ACP connection. */
export async function createHttpChat(
  ctx: Context,
  config: Omit<Bridge.AcpConfig, "stream">,
  workspaceRoot: string,
  observe?: (event: string, sessionId: string) => void
): Promise<ChatCallback> {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  const agentStream: Stream = ndJsonStream(agentToClient.writable, clientToAgent.readable)
  const clientStream: Stream = ndJsonStream(clientToAgent.writable, agentToClient.readable)
  const active = new Set<string>()
  const listeners = new Map<string, Listener>()

  await ctx.plugin({
    name: Bridge.name,
    inject: [...Bridge.inject],
    apply: (inner: Context) => Bridge.apply(inner, { ...config, stream: agentStream })
  })

  const connection = createClientApp()
    .onNotification("session/update", ({ params }) => {
      listeners.get(params.sessionId)?.(params.update as Update)
    })
    .onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" as const } }))
    .connect(clientStream)

  await connection.agent.request("initialize", {
    protocolVersion: 2,
    info: { name: "dsh-http", version: "1.0.0" },
    capabilities: {}
  })

  const close = async (sessionId: string) => {
    try {
      await connection.agent.request("session/close", { sessionId })
      observe?.("closed", sessionId)
    } finally {
      active.delete(sessionId)
    }
  }

  // Reserve before awaiting ACP so two resumes cannot share a listener or close each other's agent.
  const open = async (requested?: string) => {
    if (requested === undefined) {
      const { sessionId } = await connection.agent.request("session/new", { cwd: workspaceRoot })
      active.add(sessionId)
      observe?.("created", sessionId)
      return sessionId
    }
    if (active.has(requested)) throw new SessionError("session_busy")
    active.add(requested)
    try {
      await connection.agent.request("session/resume", { sessionId: requested, cwd: workspaceRoot })
      return requested
    } catch {
      active.delete(requested)
      throw new SessionError("session_resume_failed")
    }
  }

  return async (messages: ChatMessage[], onText, signal, session) => {
    if (signal.aborted) throw new Error("Request aborted")
    let sessionId: string | undefined
    let resolveAbort: () => void = () => {}
    const aborted = new Promise<never>((_resolve, reject) => {
      resolveAbort = () => reject(new Error("Request aborted"))
    })
    const cancel = () => {
      if (sessionId) void connection.agent.notify("session/cancel", { sessionId }).catch(() => {})
      resolveAbort()
    }
    signal.addEventListener("abort", cancel, { once: true })
    const creation = open(session?.requested)
    try {
      if (signal.aborted) cancel()
      try {
        sessionId = await Promise.race([creation, aborted])
        session?.opened(sessionId)
      } catch (err) {
        if (signal.aborted) {
          void creation.then(close).catch(() => {})
        }
        throw err
      }
      let resolveTerminal: (reason: string) => void = () => {}
      const terminal = new Promise<string>((resolve) => { resolveTerminal = resolve })
      listeners.set(sessionId, (update) => {
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = update.content
          if (content && typeof content === "object" && "type" in content && content.type === "text" && "text" in content && typeof content.text === "string") {
            onText(content.text)
          }
        } else if (update.sessionUpdate === "state_update" && update.state === "idle") {
          observe?.("idle", sessionId!)
          resolveTerminal(update.stopReason ?? "_error")
        }
      })
      if (signal.aborted) {
        cancel()
        await aborted
      }
      const text = messages.map(message => `[${message.role}]\n${message.content}`).join("\n\n")
      await Promise.race([
        connection.agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }]
        }).then(receipt => {
          observe?.("receipt", sessionId!)
          return receipt
        }),
        aborted
      ])
      const reason = await Promise.race([terminal, aborted])
      if (signal.aborted || reason === "cancelled") throw new Error("Request aborted")
      if (reason === "max_tokens") return "length"
      if (reason !== "end_turn") throw new Error("Chat failed")
      return "stop"
    } finally {
      signal.removeEventListener("abort", cancel)
      if (sessionId) {
        listeners.delete(sessionId)
        await close(sessionId)
      }
    }
  }
}
