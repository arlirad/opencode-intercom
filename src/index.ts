import { Plugin } from "@opencode/plugin"
import { OpenCode } from "@opencode/client"
import {
  Intercom,
  type Delivery,
  type IntercomOptions,
  type IntercomPeer,
  type PeerSessionClient,
} from "./intercom.ts"

const NAMESPACE = "intercom"

function readOptions(options: Readonly<Record<string, unknown>>): IntercomOptions {
  const scope = options.scope
  const delivery = options.defaultDelivery
  const hostID = typeof options.hostID === "string" ? options.hostID.trim() : undefined
  const peers: Record<string, IntercomPeer> = {}
  if (typeof options.peers === "object" && options.peers !== null && !Array.isArray(options.peers)) {
    for (const [id, value] of Object.entries(options.peers)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
        throw new Error(`Intercom peer ID "${id}" is invalid.`)
      }
      if (id === hostID) throw new Error(`Intercom peer ID "${id}" matches this host's hostID.`)
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue
      const peerConfig = value as Record<string, unknown>
      if (typeof peerConfig.url !== "string") continue
      const url = peerConfig.url.trim().replace(/\/+$/, "")
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new Error(`Intercom peer "${id}" has an invalid URL.`)
      }
      if (parsed.username || parsed.password) {
        throw new Error(`Intercom peer "${id}" URL must not embed credentials. Use passwordEnv instead.`)
      }
      if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
        throw new Error(`Intercom peer "${id}" must use HTTPS, unless it connects to localhost.`)
      }
      const passwordEnv = typeof peerConfig.passwordEnv === "string" ? peerConfig.passwordEnv : undefined
      const configuredPassword = typeof peerConfig.password === "string" ? peerConfig.password : undefined
      const password = passwordEnv ? process.env[passwordEnv] : configuredPassword
      if (passwordEnv && !password) {
        throw new Error(`Intercom peer "${id}" requires environment variable ${passwordEnv}.`)
      }
      const username = typeof peerConfig.username === "string" ? peerConfig.username : "opencode"
      const headers = password
        ? { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
        : undefined
      const client = OpenCode.make({ baseUrl: url, headers })
      peers[id] = {
        id,
        url,
        sessions: client.session as unknown as PeerSessionClient,
      }
    }
  }
  if (Object.keys(peers).length > 0 && !hostID) {
    throw new Error("Set plugins.intercom.hostID when configuring inter-host peers.")
  }
  return {
    hostID,
    peers,
    scope: scope === "project" || scope === "all" || scope === "directory" ? scope : undefined,
    limit: typeof options.limit === "number" && Number.isFinite(options.limit) ? options.limit : undefined,
    defaultDelivery: delivery === "queue" || delivery === "steer" ? delivery : undefined,
  }
}

function fail(error: unknown): { content: string } {
  const message = error instanceof Error ? error.message : String(error)
  return { content: `intercom error: ${message}` }
}

function requireString(input: unknown, field: string): string {
  if (typeof input !== "object" || input === null) throw new Error(`Missing input. Expected an object with "${field}".`)
  const value = (input as Record<string, unknown>)[field]
  if (typeof value !== "string") throw new Error(`Missing or invalid "${field}" (expected a string).`)
  return value
}

function optionalString(input: unknown, field: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "string" ? value : undefined
}

function optionalBoolean(input: unknown, field: string): boolean | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "boolean" ? value : undefined
}

function optionalNumber(input: unknown, field: string): number | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function optionalDelivery(input: unknown): Delivery | undefined {
  const value = optionalString(input, "delivery")
  return value === "queue" || value === "steer" ? value : undefined
}

export default Plugin.define({
  id: "intercom",
  async setup(ctx) {
    const intercom = new Intercom({
      directory: ctx.location.directory,
      projectID: ctx.location.project.id,
      sessions: ctx.session as unknown as ConstructorParameters<typeof Intercom>[0]["sessions"],
      storage: ctx.storage as unknown as ConstructorParameters<typeof Intercom>[0]["storage"],
      options: readOptions(ctx.options),
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: NAMESPACE,
        description: "Talk to other OpenCode sessions: list them, send messages, ask questions, read replies.",
      })

      editor.add({
        name: "create",
        description:
          "Create a new OpenCode session. The new session starts idle and independent by default; optionally give it a title, agent, or parent session. Use the returned session ID with intercom_send or intercom_ask to give it work.",
        input: {
          type: "object",
          properties: {
            title: {
              type: "string",
              description: "Optional title for the new session.",
            },
            agent: {
              type: "string",
              description: "Optional agent ID, for example build or reviewer.",
            },
            parent: {
              type: "string",
              description: "Optional parent session alias, title, or ID. The new session becomes its child.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            const result = await intercom.create({
              callerID: context.sessionID,
              title: optionalString(input, "title"),
              agent: optionalString(input, "agent"),
              parent: optionalString(input, "parent"),
            })
            return { content: intercom.formatCreate(result) }
          } catch (error) {
            return fail(error)
          }
        },
      })

      editor.add({
        name: "sessions",
        description:
          "List the OpenCode sessions available for inter-session messaging. Shows each session's intercom alias, busy/idle status, title, and session ID. Use the alias, title, or session ID with intercom_send, intercom_ask, and intercom_read.",
        input: {
          type: "object",
          properties: {
            includeChildren: {
              type: "boolean",
              description: "Also list subagent child sessions. Defaults to false (top-level sessions only).",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            return {
              content: await intercom.list(context.sessionID, {
                includeChildren: optionalBoolean(input, "includeChildren"),
              }),
            }
          } catch (error) {
            return fail(error)
          }
        },
      })

      editor.add({
        name: "name",
        description:
          "Set or clear this session's intercom alias so other sessions can address it by a short name instead of a long session ID. Aliases are local to the plugin. Pass an empty string to clear the alias.",
        input: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: 'Alias for this session, for example "backend" or "frontend". Pass "" to clear it.',
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            const requested = requireString(input, "name")
            const alias = await intercom.setAlias(context.sessionID, requested)
            return { content: intercom.formatName(context.sessionID, alias) }
          } catch (error) {
            return fail(error)
          }
        },
      })

      editor.add({
        name: "send",
        description:
          "Send a message to another OpenCode session. The message is delivered as a user prompt to that session and runs its normal agent loop. Fire-and-forget: this returns once the message is admitted, not when the target answers. Use intercom_ask when you need the answer in this turn.",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: "Target session alias, title, or session ID.",
            },
            message: {
              type: "string",
              description: "Message to deliver to the target session.",
            },
            delivery: {
              type: "string",
              enum: ["queue", "steer"],
              description:
                '"queue" (default) waits until the target finishes its current turn; "steer" interrupts the current turn.',
            },
            replyTo: {
              type: "string",
              description:
                "Internal correlation token used by intercom_ask. When replying to an intercom question, pass the exact replyTo token from the incoming message. Reply delivery is automatically steered to the waiting session.",
            },
          },
          required: ["to", "message"],
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            const result = await intercom.send({
              callerID: context.sessionID,
              to: requireString(input, "to"),
              message: requireString(input, "message"),
              delivery: optionalDelivery(input),
              replyTo: optionalString(input, "replyTo"),
            })
            return { content: intercom.formatSend(result) }
          } catch (error) {
            return fail(error)
          }
        },
      })

      editor.add({
        name: "ask",
        description:
          "Send a question to another OpenCode session without blocking the current turn. The target is instructed to think fully, then call intercom_send with the supplied replyTo token; the final answer arrives later as a separate intercom message. Use intercom_send instead for fire-and-forget messages that do not require a reply.",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: "Target session alias, title, or session ID.",
            },
            message: {
              type: "string",
              description: "Question or request to deliver to the target session.",
            },
          },
          required: ["to", "message"],
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            const result = await intercom.ask({
              callerID: context.sessionID,
              to: requireString(input, "to"),
              message: requireString(input, "message"),
            })
            return { content: intercom.formatAsk(result) }
          } catch (error) {
            return fail(error)
          }
        },
      })

      editor.add({
        name: "read",
        description:
          "Read recent messages from a session. Defaults to this session. Useful for checking a late answer after intercom_send, or for inspecting what another session is doing. Returns user, assistant, synthetic, and system text messages.",
        input: {
          type: "object",
          properties: {
            session: {
              type: "string",
              description: "Session alias, title, or ID. Defaults to this session.",
            },
            limit: {
              type: "number",
              description: "How many recent messages to return. Defaults to 10, maximum 50.",
            },
            assistantOnly: {
              type: "boolean",
              description: "Only return assistant messages.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (input, context) => {
          try {
            const result = await intercom.read({
              callerID: context.sessionID,
              session: optionalString(input, "session"),
              limit: optionalNumber(input, "limit"),
              assistantOnly: optionalBoolean(input, "assistantOnly"),
            })
            return { content: intercom.formatRead(result) }
          } catch (error) {
            return fail(error)
          }
        },
      })
    })
  },
})
