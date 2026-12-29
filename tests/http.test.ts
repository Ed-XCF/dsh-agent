import { describe, expect, test } from "bun:test"
import { mkdtempSync, renameSync, rmSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bridge } from "./http-harness.ts"
import { createHttpServer, type ChatCallback } from "../src/http.ts"
import { MockAdapter, textResponse, untilFrame } from "./harness.ts"

const messages = [{ role: "user" as const, content: "hello" }]

function start(chat: ChatCallback) {
  const server = createHttpServer({ token: "secret", model: "test-model", port: 0, chat })
  const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${server.port}${path}`, init)
  const post = (body: unknown) => request("/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) })
  return { server, request, post }
}

describe("HTTP chat", () => {
  test("authenticates, rejects browser origins, and lists the configured model", async () => {
    const h = start(async () => "stop")
    try {
      expect((await h.request("/v1/models")).status).toBe(401)
      expect((await h.request("/v1/models", { headers: { authorization: "Bearer secret", origin: "https://example.com" } })).status).toBe(403)
      expect(await (await h.request("/v1/models", { headers: { authorization: "Bearer secret" } })).json()).toMatchObject({ object: "list", data: [{ id: "test-model", object: "model" }] })
    } finally { h.server.stop(true) }
  })

  test("returns a JSON completion and passes history to the backend", async () => {
    let received: unknown
    const h = start(async (input, onText) => { received = input; onText("hel"); onText("lo"); return "stop" })
    try {
      const history = [{ role: "assistant", content: "previous" }, ...messages]
      const response = await h.post({ model: "test-model", messages: history })
      expect(response.status).toBe(200)
      expect(received).toEqual(history)
      expect(await response.json()).toMatchObject({ object: "chat.completion", model: "test-model", choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })
    } finally { h.server.stop(true) }
  })

  test("streams incremental text and a stable terminal frame", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = start(async (_messages, onText) => { onText("first"); await gate; onText("second"); return "length" })
    try {
      const response = await h.post({ model: "test-model", messages, stream: true })
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let text = ""
      while (!text.includes('"content":"first"')) {
        const part = await reader.read()
        if (part.done) throw new Error("Stream ended before first text")
        text += decoder.decode(part.value, { stream: true })
      }
      expect(text).not.toContain("second")
      release()
      for (;;) { const part = await reader.read(); if (part.done) break; text += decoder.decode(part.value, { stream: true }) }
      const frames = text.split("\n\n").filter(Boolean).map(frame => frame.slice(6))
      expect(frames.pop()).toBe("[DONE]")
      const chunks = frames.map(frame => JSON.parse(frame))
      expect(chunks[0].choices[0].delta).toEqual({ role: "assistant" })
      expect(chunks.map(chunk => chunk.choices[0].delta.content).filter(Boolean)).toEqual(["first", "second"])
      expect(chunks.at(-1).choices[0].finish_reason).toBe("length")
      expect(new Set(chunks.map(chunk => chunk.id)).size).toBe(1)
      expect(new Set(chunks.map(chunk => chunk.created)).size).toBe(1)
      expect(chunks.every(chunk => chunk.object === "chat.completion.chunk" && chunk.model === "test-model" && chunk.choices[0].index === 0)).toBe(true)
    } finally { release(); h.server.stop(true) }
  })

  test("rejects malformed and unsupported input and sanitizes errors", async () => {
    const h = start(async () => { throw new Error("private credential") })
    try {
      for (const body of [{ model: "wrong", messages }, { model: "test-model", messages: [] }, { model: "test-model", messages: [{ role: "tool", content: "x" }] }, { model: "test-model", messages, tools: [] }, { model: "test-model", messages, stream: "yes" }]) {
        const response = await h.post(body)
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: { type: "invalid_request_error" } })
      }
      expect((await h.request("/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer secret" }, body: "{" })).status).toBe(400)
      const response = await h.post({ model: "test-model", messages })
      expect(response.status).toBe(500)
      const body = await response.text()
      expect(body).toContain("server_error")
      expect(body).not.toContain("private credential")
    } finally { h.server.stop(true) }
  })

  test("runs concurrent requests through the real bridge", async () => {
    const adapter = new MockAdapter([textResponse("alpha"), textResponse("beta")])
    const h = await bridge(adapter)
    try {
      const responses = await Promise.all([h.send("one"), h.send("two")])
      expect(responses.map(response => response.status)).toEqual([200, 200])
      const bodies = await Promise.all(responses.map(async response => await response.json() as { choices: { message: { content: string }; finish_reason: string }[] }))
      expect(bodies.map(body => body.choices[0].message.content).sort()).toEqual(["alpha", "beta"])
      expect(bodies.every(body => body.choices[0].finish_reason === "stop")).toBe(true)
      expect(adapter.requests.length).toBe(2)
      await untilFrame(() => h.ctx.agents.list().length === 0)
    } finally { await h.dispose() }
  })

  test("closes a session created after its request was aborted", async () => {
    const adapter = new MockAdapter([])
    const original = adapter.listModels.bind(adapter)
    let release!: () => void
    let entered = false
    const gate = new Promise<void>(resolve => { release = resolve })
    adapter.listModels = async provider => { entered = true; await gate; return original(provider) }
    const h = await bridge(adapter)
    const controller = new AbortController()
    try {
      const request = h.chat(messages, () => {}, controller.signal).catch(() => undefined)
      await untilFrame(() => entered)
      controller.abort()
      await request
      release()
      await untilFrame(() => h.events.some(item => item.event === "closed"))
      const created = h.events.find(item => item.event === "created")
      expect(created).toBeDefined()
      expect(h.events.find(item => item.event === "closed")?.sessionId).toBe(created?.sessionId)
      expect(h.ctx.agents.list()).toHaveLength(0)
      expect(adapter.requests).toHaveLength(0)
    } finally { release(); await h.dispose() }
  })

  test("waits for idle after receipt and excludes reasoning from HTTP", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const adapter = new MockAdapter([])
    adapter.stream = () => ({ async *[Symbol.asyncIterator]() {
      yield { type: "block-start" as const, index: 0, blockType: "reasoning" as const }
      yield { type: "reasoning-delta" as const, index: 0, text: "private reasoning" }
      yield { type: "block-end" as const, index: 0, block: { type: "reasoning" as const, text: "private reasoning" } }
      await gate
      for (const chunk of textResponse("visible")) yield chunk
    } })
    const h = await bridge(adapter)
    try {
      let finished = false
      const pending = h.send("hello").then(async response => { const text = await response.text(); finished = true; return { response, text } })
      await untilFrame(() => h.events.some(item => item.event === "receipt"))
      expect(h.events.some(item => item.event === "idle")).toBe(false)
      expect(finished).toBe(false)
      release()
      const result = await pending
      expect(result.response.status).toBe(200)
      expect(result.text).toContain("visible")
      expect(result.text).not.toContain("private reasoning")
      expect(h.events.some(item => item.event === "idle")).toBe(true)
    } finally { release(); await h.dispose() }
  })

  test("cancels an active request without affecting another session", async () => {
    const adapter = new MockAdapter([textResponse("other")])
    const original = adapter.stream.bind(adapter)
    let started = false
    let cancelled = false
    let calls = 0
    adapter.stream = options => {
      if (calls++ > 0) return original(options)
      return { async *[Symbol.asyncIterator]() {
        started = true
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) { cancelled = true; resolve(); return }
          options.signal?.addEventListener("abort", () => { cancelled = true; resolve() }, { once: true })
        })
      } }
    }
    const h = await bridge(adapter)
    const controller = new AbortController()
    try {
      const first = h.send("cancel me", controller.signal).catch(() => undefined)
      await untilFrame(() => started)
      const second = h.send("continue")
      controller.abort()
      await first
      const response = await second
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("other")
      await untilFrame(() => cancelled && h.ctx.agents.list().length === 0)
    } finally { controller.abort(); await h.dispose() }
  })

  test("sanitizes real bridge backend failure and closes its session", async () => {
    const adapter = new MockAdapter([])
    adapter.stream = () => ({ async *[Symbol.asyncIterator]() { throw new Error("private provider secret") } })
    const h = await bridge(adapter)
    try {
      const response = await h.send("fail")
      expect(response.status).toBe(500)
      expect(await response.text()).not.toContain("private provider secret")
      await untilFrame(() => h.ctx.agents.list().length === 0)
    } finally { await h.dispose() }
  })
})

test("HTTP resumes native history once after process exit and rejects unavailable sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "http-resume-"))
  const root = join(dir, "restored")
  try {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "http-first-turn.ts"), join(dir, "original")])
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const { sessionId } = JSON.parse(child.stdout.toString())
    expect(sessionId).toBeString()
    renameSync(join(dir, "original"), root)
    const adapter = new MockAdapter([textResponse("answer-two")])
    const h = await bridge(adapter, root)
    try {
      const original = adapter.stream.bind(adapter)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let started = false
      adapter.stream = options => ({ async *[Symbol.asyncIterator]() {
        started = true
        await gate
        yield* original(options)
      } })
      const response = await h.send("question-two", undefined, true, sessionId)
      try {
        await untilFrame(() => started)
        expect((await h.send("overlap", undefined, false, sessionId)).status).toBe(409)
      } finally { release() }
      const stream = await response.text()
      expect(stream).toContain('"sessionId":"' + sessionId + '"')
      expect(stream).toEndWith("data: [DONE]\n\n")
      expect(stream).not.toContain("answer-one")
      for (const token of ["question-one", "answer-one", "question-two"]) {
        expect(JSON.stringify(adapter.requests[0]).split(token)).toHaveLength(2)
      }
      expect((await h.send("bad", undefined, false, "../bad")).status).toBe(400)
      expect((await h.send("missing", undefined, false, crypto.randomUUID())).status).toBe(422)
      const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find(name => name.includes(sessionId) && name.includes(".jsonl"))!
      writeFileSync(join(root, file), "broken\n")
      const failed = await (await h.send("broken", undefined, true, sessionId)).text()
      expect(failed).toContain("session_resume_failed")
      expect(failed).not.toContain("[DONE]")
      expect(adapter.requests).toHaveLength(1)
    } finally { await h.dispose() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("resume accepts only sessionId and new messages while enforcing explicit model selection", async () => {
  const root = mkdtempSync(join(tmpdir(), "http-sse-"))
  const adapter = new MockAdapter([textResponse("first"), textResponse("second")])
  const h = await bridge(adapter, root)
  try {
    const stream = await (await h.send("start", undefined, true)).text()
    const terminal = stream.split("\n\n").at(-3)!
    const { sessionId } = JSON.parse(terminal.slice(6))
    expect(sessionId).toBeString()
    const post = (body: unknown) => fetch(new URL("/v1/chat/completions", h.server.url), {
      method: "POST", headers: { authorization: "Bearer secret" }, body: JSON.stringify(body)
    })
    expect((await post({ messages })).status).toBe(400)
    expect((await post({ sessionId, messages, model: "other" })).status).toBe(400)
    const response = await post({ sessionId, messages })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ sessionId, model: "mock", choices: [{ message: { content: "second" } }] })
  } finally {
    await h.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
