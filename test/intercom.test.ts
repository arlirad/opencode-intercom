import { describe, expect, test } from "bun:test"
import {
  Intercom,
  extractIntercomReply,
  extractReply,
  formatIncoming,
  statusOf,
  type IntercomHost,
  type IntercomSessions,
  type SessionMessageRow,
  type SessionRow,
} from "../src/intercom.ts"

function session(id: string, title: string, overrides: Partial<SessionRow["time"]> = {}): SessionRow {
  return {
    id,
    title,
    time: { created: 1_000, updated: 2_000, ...overrides },
  }
}

class FakeSessions implements IntercomSessions {
  rows: SessionRow[] = [session("ses_alpha000000000001", "Backend API"), session("ses_beta0000000000002", "Frontend UI")]
  messages = new Map<string, SessionMessageRow[]>()
  prompts: Array<{
    sessionID: string
    text: string
    delivery?: "queue" | "steer"
    metadata?: Record<string, unknown>
  }> = []
  waiters = new Map<string, Array<() => void>>()
  responder?: (sessionID: string, promptID: string) => SessionMessageRow | undefined
  explicitReply?: string
  private counter = 0

  async create(input?: {
    parentID?: string | null
    title?: string | null
    agent?: string | null
    location?: { directory: string } | null
  }): Promise<SessionRow> {
    this.counter += 1
    const row = session(`ses_created_${this.counter}`, input?.title ?? "New session")
    this.rows.push({ ...row, parentID: input?.parentID ?? undefined })
    return this.rows[this.rows.length - 1]!
  }

  async list() {
    return { data: this.rows, cursor: {} }
  }

  async get(input: { sessionID: string }): Promise<SessionRow> {
    const row = this.rows.find((candidate) => candidate.id === input.sessionID)
    if (!row) throw new Error(`Session not found: ${input.sessionID}`)
    return row
  }

  async prompt(input: {
    sessionID: string
    text: string
    delivery?: "queue" | "steer"
    metadata?: Record<string, unknown>
  }) {
    this.prompts.push(input)
    this.counter += 1
    const promptID = `msg_user_${this.counter}`
    const messages = this.messages.get(input.sessionID) ?? []
    messages.push({
      id: promptID,
      type: "user",
      time: { created: Date.now() },
      text: input.text,
      metadata: input.metadata,
    })
    this.messages.set(input.sessionID, messages)
    const reply = this.responder?.(input.sessionID, promptID)
    const intercom = input.metadata?.intercom
    if (reply && intercom && typeof intercom === "object" && "kind" in intercom && intercom.kind === "question") {
      setTimeout(() => {
        const targetMessages = this.messages.get(input.sessionID) ?? []
        targetMessages.push(reply)
        this.messages.set(input.sessionID, targetMessages)
        const callerID = "from" in intercom && typeof intercom.from === "string" ? intercom.from : ""
        const replyMessage: SessionMessageRow = {
          id: `${promptID}_reply`,
          type: "user",
          time: { created: Date.now() },
          text: `wrapped: ${reply.content?.[0]?.text ?? ""}`,
          metadata: {
            intercom: {
              kind: "reply",
              requestID: "requestID" in intercom ? intercom.requestID : undefined,
              from: input.sessionID,
              body: this.explicitReply ?? reply.content?.[0]?.text ?? "",
            },
          },
        }
        const list = this.messages.get(callerID) ?? []
        list.push(replyMessage)
        this.messages.set(callerID, list)
        this.flush(callerID)
      }, 5)
    }
    return { id: promptID, sessionID: input.sessionID, time: { created: Date.now() } }
  }

  async context(input: { sessionID: string }) {
    return this.messages.get(input.sessionID) ?? []
  }

  async wait(input: { sessionID: string }) {
    const list = this.messages.get(input.sessionID) ?? []
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(input.sessionID) ?? []
      waiters.push(resolve)
      this.waiters.set(input.sessionID, waiters)
    })
  }

  flush(sessionID: string) {
    const waiters = this.waiters.get(sessionID) ?? []
    this.waiters.delete(sessionID)
    for (const resolve of waiters) resolve()
  }
}

function host(sessions: FakeSessions, options?: IntercomHost["options"]): IntercomHost {
  const storage = new Map<string, unknown>()
  return {
    directory: "/project",
    projectID: "prj_test",
    sessions,
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => {
        storage.set(key, value)
      },
    },
    options,
  }
}

function assistant(id: string, text: string, finish = "stop"): SessionMessageRow {
  return {
    id,
    type: "assistant",
    time: { created: Date.now() },
    content: [{ type: "text", text }],
    finish,
  }
}

describe("formatIncoming", () => {
  test("identifies the sender and tells the target how to reply", () => {
    const text = formatIncoming({
      fromLabel: "backend",
      fromID: "ses_alpha",
      text: "What is the API shape?",
      expectsReply: true,
    })
    expect(text).toContain('from "backend" (ses_alpha)')
    expect(text).toContain("What is the API shape?")
    expect(text).toContain("waiting for your answer")
    expect(text).toContain('to="ses_alpha"')
  })

  test("gives the async reply target for fire-and-forget messages", () => {
    const text = formatIncoming({ fromLabel: "ui", fromID: "ses_beta", text: "FYI", expectsReply: false })
    expect(text).toContain('to="ses_beta"')
  })
})

describe("extractReply", () => {
  const prompt: SessionMessageRow = { id: "u1", type: "user", time: { created: 1 }, text: "hi" }

  test("ignores messages before the prompt and returns the last assistant text", () => {
    const messages = [
      { id: "old", type: "assistant", time: { created: 0 }, content: [{ type: "text", text: "old" }], finish: "stop" },
      prompt,
      assistant("a1", "first pass", "tool-calls"),
      assistant("a2", "final answer"),
    ] satisfies SessionMessageRow[]
    expect(extractReply(messages, "u1")).toEqual({ text: "final answer", incomplete: false })
  })

  test("waits while the last assistant message is unfinished", () => {
    const messages = [
      prompt,
      {
        id: "a1",
        type: "assistant",
        time: { created: 2 },
        content: [{ type: "text", text: "still typing" }],
      },
    ] satisfies SessionMessageRow[]
    expect(extractReply(messages, "u1")).toBeUndefined()
  })

  test("reports a tool-only answer as incomplete", () => {
    const messages = [
      prompt,
      { id: "a1", type: "assistant", time: { created: 2 }, content: [], finish: "stop" },
    ] satisfies SessionMessageRow[]
    expect(extractReply(messages, "u1")).toEqual({ text: "", incomplete: true })
  })
})

describe("statusOf", () => {
  test("derives busy, idle, and archived states", () => {
    expect(statusOf(session("s", "t", { busy: 10, idle: 5 }))).toBe("working")
    expect(statusOf(session("s", "t", { busy: 5, idle: 10 }))).toBe("idle")
    expect(statusOf(session("s", "t", { archived: 20 }))).toBe("archived")
  })
})

describe("aliases", () => {
  test("sets, resolves, and clears an alias", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    expect(await intercom.setAlias("ses_alpha000000000001", "be-api")).toBe("be-api")
    const resolved = await intercom.resolve("be-api", "ses_beta0000000000002")
    expect(resolved.id).toBe("ses_alpha000000000001")
    expect(resolved.alias).toBe("be-api")

    await intercom.setAlias("ses_alpha000000000001", "")
    await expect(intercom.resolve("be-api", "ses_beta0000000000002")).rejects.toThrow(/No session matches/)
  })

  test("refuses an alias that is already taken", async () => {
    const intercom = new Intercom(host(new FakeSessions()))
    await intercom.setAlias("ses_alpha000000000001", "backend")
    await expect(intercom.setAlias("ses_beta0000000000002", "backend")).rejects.toThrow(/already used/)
  })
})

describe("resolve", () => {
  test("resolves by title, unique title fragment, and ID suffix", async () => {
    const intercom = new Intercom(host(new FakeSessions()))
    expect((await intercom.resolve("Backend API", "ses_beta0000000000002")).id).toBe("ses_alpha000000000001")
    expect((await intercom.resolve("frontend", "ses_alpha000000000001")).id).toBe("ses_beta0000000000002")
    expect((await intercom.resolve("0000000000002", "ses_alpha000000000001")).id).toBe("ses_beta0000000000002")
  })

  test("reports ambiguous references instead of guessing", async () => {
    const sessions = new FakeSessions()
    sessions.rows.push(session("ses_gamma000000000003", "Backend worker"))
    const intercom = new Intercom(host(sessions))
    await expect(intercom.resolve("backend", "ses_beta0000000000002")).rejects.toThrow(/ambiguous/)
  })

  test("refuses messaging yourself", async () => {
    const intercom = new Intercom(host(new FakeSessions()))
    await expect(intercom.resolve("self", "ses_alpha000000000001")).rejects.toThrow(/cannot send a message to itself/)
  })
})

describe("send", () => {
  test("delivers a queued prompt with sender metadata", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    await intercom.setAlias("ses_alpha000000000001", "backend")

    const result = await intercom.send({
      callerID: "ses_alpha000000000001",
      to: "Frontend UI",
      message: "Please expose the new field.",
    })

    expect(result.target.id).toBe("ses_beta0000000000002")
    expect(result.delivery).toBe("queue")
    expect(sessions.prompts).toHaveLength(1)
    const prompt = sessions.prompts[0]!
    expect(prompt.sessionID).toBe("ses_beta0000000000002")
    expect(prompt.text).toContain('from "backend"')
    expect(prompt.text).toContain("Please expose the new field.")
    expect(prompt.metadata).toMatchObject({
      intercom: { kind: "message", from: "local/ses_alpha000000000001", to: "ses_beta0000000000002" },
    })

    await intercom.send({
      callerID: "ses_beta0000000000002",
      to: "Backend API",
      message: "Final answer",
      replyTo: "req_test",
    })
    expect(sessions.prompts.at(-1)!.delivery).toBe("steer")
    expect(sessions.prompts.at(-1)!.metadata).toMatchObject({
      intercom: { kind: "reply", requestID: "req_test", body: "Final answer" },
    })
  })

  test("routes qualified host/session references through a peer client", async () => {
    const local = new FakeSessions()
    const remote = new FakeSessions()
    const intercom = new Intercom({
      ...host(local, {
        hostID: "workstation",
        peers: {
          server: { id: "server", url: "https://server.example", sessions: remote },
        },
      }),
    })

    const result = await intercom.send({
      callerID: "ses_alpha000000000001",
      to: "server/ses_beta0000000000002",
      message: "Remote hello",
    })
    expect(result.target.hostID).toBe("server")
    expect(remote.prompts).toHaveLength(1)
    expect(remote.prompts[0]!.sessionID).toBe("ses_beta0000000000002")
    expect(remote.prompts[0]!.text).toContain('from "Backend API" (workstation/ses_alpha000000000001)')
  })

  test("routes a remote ask reply back through the configured peer", async () => {
    const local = new FakeSessions()
    const remote = new FakeSessions()
    const intercom = new Intercom({
      ...host(local, {
        hostID: "workstation",
        peers: {
          server: { id: "server", url: "https://server.example", sessions: remote },
        },
      }),
    })
    const ask = await intercom.ask({
      callerID: "ses_alpha000000000001",
      to: "server/ses_beta0000000000002",
      message: "Please check this.",
    })
    const question = remote.prompts[0]!
    expect(question.metadata).toMatchObject({
      intercom: {
        kind: "question",
        from: "workstation/ses_alpha000000000001",
        to: "server/ses_beta0000000000002",
      },
    })
    expect(ask.target.hostID).toBe("server")

    const serverIntercom = new Intercom({
      ...host(remote, {
        hostID: "server",
        peers: {
          workstation: { id: "workstation", url: "https://workstation.example", sessions: local },
        },
      }),
    })
    const reply = await serverIntercom.send({
      callerID: "ses_beta0000000000002",
      to: "workstation/ses_alpha000000000001",
      message: "I checked it; this is safe.",
      replyTo: ask.requestID,
    })
    expect(reply.delivery).toBe("steer")
    expect(local.prompts.at(-1)!.metadata).toMatchObject({
      intercom: {
        kind: "reply",
        requestID: ask.requestID,
        from: "server/ses_beta0000000000002",
      },
    })
  })
})

describe("create", () => {
  test("creates an independent session and returns its address", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    const result = await intercom.create({
      callerID: "ses_alpha000000000001",
      title: "Worker",
      agent: "build",
    })
    expect(result.id).toBe("ses_created_1")
    expect(result.title).toBe("Worker")
    expect(result.parentID).toBeUndefined()
    expect(sessions.rows.at(-1)?.title).toBe("Worker")
    expect(intercom.formatCreate(result)).toContain("intercom_send")
  })

  test("can create a child of another session", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    const result = await intercom.create({
      callerID: "ses_alpha000000000001",
      title: "Child worker",
      parent: "Frontend UI",
    })
    expect(result.parentID).toBe("ses_beta0000000000002")
  })
})

describe("ask", () => {
  test("dispatches without waiting for the target", async () => {
    const sessions = new FakeSessions()
    sessions.responder = (_sessionID, promptID) => assistant(`${promptID}_answer`, "Use PATCH /users/:id")
    const intercom = new Intercom(host(sessions))

    const result = await intercom.ask({
      callerID: "ses_alpha000000000001",
      to: "Frontend UI",
      message: "Which endpoint should I call?",
    })

    expect(result.requestID).toMatch(/^req_/)
    expect(sessions.prompts[0]!.delivery).toBe("queue")
    expect(sessions.prompts[0]!.text).toContain("waiting for your answer")
  })

  test("includes a correlation token for the explicit reply", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    const result = await intercom.ask({
      callerID: "ses_alpha000000000001",
      to: "Frontend UI",
      message: "What is the final recommendation?",
    })
    expect(sessions.prompts[0]!.text).toContain(`replyTo="${result.requestID}"`)
    expect(sessions.prompts[0]!.metadata).toMatchObject({
      intercom: { kind: "question", requestID: result.requestID },
    })
  })

})

describe("read and list", () => {
  test("reads recent messages with intercom sender metadata", async () => {
    const sessions = new FakeSessions()
    sessions.messages.set("ses_alpha000000000001", [
      { id: "u1", type: "user", time: { created: 1 }, text: "hello" },
      {
        id: "a1",
        type: "assistant",
        time: { created: 2 },
        content: [{ type: "text", text: "hi there" }],
        finish: "stop",
      },
    ])
    const intercom = new Intercom(host(sessions))
    const result = await intercom.read({ callerID: "ses_alpha000000000001", limit: 5 })
    expect(result.messages.map((message) => message.role)).toEqual(["user", "assistant"])
    expect(result.messages[1]!.text).toBe("hi there")
  })

  test("lists aliases and marks the caller", async () => {
    const sessions = new FakeSessions()
    const intercom = new Intercom(host(sessions))
    await intercom.setAlias("ses_alpha000000000001", "backend")
    const text = await intercom.list("ses_alpha000000000001")
    expect(text).toContain("@backend")
    expect(text).toContain("[you]")
    expect(text).toContain("Frontend UI")
  })
})
