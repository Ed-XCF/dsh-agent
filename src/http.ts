export type ChatMessage = {
  role: "system" | "developer" | "user" | "assistant"
  content: string
}

export type ChatCallback = (
  messages: ChatMessage[],
  onText: (text: string) => void,
  signal: AbortSignal,
  session?: { requested: string | undefined; opened: (id: string) => void }
) => Promise<"stop" | "length">

export class SessionError extends Error {
  readonly code: "session_busy" | "session_resume_failed"

  constructor(code: SessionError["code"]) {
    super(code === "session_busy" ? "Session is busy" : "Cannot resume session in this workspace")
    this.code = code
  }
}

function chatFailure(cause: unknown) {
  if (cause instanceof SessionError) {
    return { status: cause.code === "session_busy" ? 409 : 422,
      error: { message: cause.message, type: "invalid_request_error", param: "sessionId", code: cause.code } }
  }
  return { status: 500, error: { message: "Chat completion failed", type: "server_error", param: null, code: null } }
}

export interface HttpOptions {
  token: string
  model: string
  chat: ChatCallback
  port?: number
}

function error(status: number, message: string, type = "invalid_request_error"): Response {
  return Response.json({ error: { message, type, param: null, code: null } }, { status })
}

export function createHttpServer(options: HttpOptions) {
  if (!options.token) throw new Error("HTTP token is required")
  if (!options.model) throw new Error("HTTP model is required")
  return Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 8787,
    async fetch(request, server) {
      if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
        return error(403, "Browser requests are not allowed")
      }
      if (request.headers.get("authorization") !== `Bearer ${options.token}`) {
        return error(401, "Invalid authentication", "authentication_error")
      }
      const path = new URL(request.url).pathname
      if (path === "/v1/models" && request.method === "GET") {
        return Response.json({ object: "list", data: [{ id: options.model, object: "model", created: 0, owned_by: "dsh-agent" }] })
      }
      if (path !== "/v1/chat/completions") return error(404, "Not found")
      if (request.method !== "POST") return error(405, "Method not allowed")
      server.timeout(request, 0)
      let input: unknown
      try {
        input = await request.json()
      } catch {
        return error(400, "Invalid JSON")
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) return error(400, "Expected a JSON object")
      const body = input as Record<string, unknown>
      const allowed = new Set(["model", "messages", "stream", "sessionId"])
      if (Object.keys(body).some(key => !allowed.has(key))) return error(400, "Unsupported request parameter")
      const requested = body.sessionId
      if (body.model !== options.model && !(requested !== undefined && body.model === undefined)) {
        return error(400, "Unknown model")
      }
      if (body.stream !== undefined && typeof body.stream !== "boolean") return error(400, "Invalid stream value")
      if (!Array.isArray(body.messages) || body.messages.length === 0 || !body.messages.every((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false
        const message = item as Record<string, unknown>
        return Object.keys(message).every(key => key === "role" || key === "content") &&
          ["system", "developer", "user", "assistant"].includes(message.role as string) && typeof message.content === "string"
      })) return error(400, "Messages must contain text and supported roles")
      if (requested !== undefined && (typeof requested !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(requested))) {
        return error(400, "Invalid sessionId")
      }
      let sessionId: string | undefined
      const session = { requested, opened: (value: string) => { sessionId = value } }
      const messages = body.messages as ChatMessage[]
      const id = `chatcmpl-${crypto.randomUUID()}`
      const created = Math.floor(Date.now() / 1000)
      const abort = new AbortController()
      const onAbort = () => abort.abort()
      if (request.signal.aborted) abort.abort()
      else request.signal.addEventListener("abort", onAbort, { once: true })
      const cleanup = () => request.signal.removeEventListener("abort", onAbort)
      if (!body.stream) {
        let content = ""
        try {
          const finish = await options.chat(messages, text => { content += text }, abort.signal, session)
          return Response.json({ id, sessionId, object: "chat.completion", created, model: options.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }] })
        } catch (cause) {
          const failure = chatFailure(cause)
          return Response.json({ error: failure.error }, { status: failure.status })
        } finally {
          cleanup()
        }
      }
      const encoder = new TextEncoder()
      let closed = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (value: unknown) => {
            if (!closed && !abort.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
          }
          const chunk = (delta: Record<string, string>, finish: string | null) => ({ id, object: "chat.completion.chunk", created, model: options.model, choices: [{ index: 0, delta, finish_reason: finish }] })
          send(chunk({ role: "assistant" }, null))
          void (async () => {
            try {
              const finish = await options.chat(messages, text => { if (text) send(chunk({ content: text }, null)) }, abort.signal, session)
              send({ ...chunk({}, finish), sessionId })
              if (!closed && !abort.signal.aborted) controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            } catch (cause) {
              send({ error: chatFailure(cause).error })
            } finally {
              cleanup()
              if (!closed) {
                closed = true
                controller.close()
              }
            }
          })()
        },
        cancel() {
          closed = true
          abort.abort()
          cleanup()
        }
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } })
    }
  })
}
