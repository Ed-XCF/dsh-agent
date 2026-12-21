import {
  client as createClientApp,
  ndJsonStream,
  type Stream,
  type UpdateSessionNotification
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type { Context } from "@deepseek-ai/cordis"

import * as Bridge from "./bridge.ts"
import type { ChatCallback, ChatMessage } from "./http.ts"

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
    await connection.agent.request("session/close", { sessionId })
    observe?.("closed", sessionId)
  }

  return async (messages: ChatMessage[], onText, signal) => {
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
    const creation = connection.agent.request("session/new", { cwd: workspaceRoot }).then(session => {
      observe?.("created", session.sessionId)
      return session
    })
    try {
      if (signal.aborted) cancel()
      try {
        const session = await Promise.race([creation, aborted])
        sessionId = session.sessionId
      } catch (err) {
        if (signal.aborted) {
          void creation.then(session => close(session.sessionId)).catch(() => {})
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
