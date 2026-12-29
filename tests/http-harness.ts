import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import { Context } from "@deepseek-ai/cordis"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import { mountAgentLoopTestDependencies } from "@deepseek-ai/dsh-agent-loop-testkit"
import { createHttpChat } from "../src/http-acp.ts"
import { createHttpServer } from "../src/http.ts"
import type { MockAdapter } from "./harness.ts"

export async function bridge(adapter: MockAdapter, root?: string) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { personaPrefix: "" } })
  await ctx.plugin(AgentLoop, { agents: [] })
  if (root) await ctx.plugin(Jsonl, { root })
  ctx.llm.registerAdapter(["mock"], adapter)
  const events: { event: string; sessionId: string }[] = []
  const chat = await createHttpChat(ctx, { provider: "mock", model: "mock" }, process.cwd(), (event, sessionId) => { events.push({ event, sessionId }) })
  const server = createHttpServer({ token: "secret", model: "mock", chat, port: 0 })
  const send = (text: string, signal?: AbortSignal, stream = false, sessionId?: string) => fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: text }], stream, sessionId }), signal })
  return { ctx, chat, events, server, send, dispose: async () => { server.stop(true); await ctx.fiber.dispose() } }
}
