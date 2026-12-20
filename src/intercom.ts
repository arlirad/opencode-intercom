/**
 * Core intercom logic, kept independent of the plugin runtime so it can be
 * unit-tested with a fake host.
 */

export type Delivery = "queue" | "steer"

export interface SessionRow {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  readonly time: {
    readonly created: number
    readonly updated: number
    readonly busy?: number
    readonly idle?: number
    readonly archived?: number
  }
}

export interface SessionMessageRow {
  readonly id: string
  readonly type: string
  readonly time: { readonly created: number }
  readonly text?: string
  readonly metadata?: Record<string, unknown>
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
  readonly finish?: string
  readonly error?: unknown
}

export interface IntercomSessions {
  create(input?: {
    readonly parentID?: string | null
    readonly title?: string | null
    readonly agent?: string | null
    readonly location?: { readonly directory: string } | null
  }): Promise<SessionRow>
  list(input?: {
    readonly directory?: string
    readonly project?: string
    readonly limit?: number
    readonly order?: "asc" | "desc"
    readonly archived?: boolean
  }): Promise<{ readonly data: readonly SessionRow[]; readonly cursor?: { readonly next?: string | null } }>
  get(input: { readonly sessionID: string }): Promise<SessionRow>
  prompt(input: {
    readonly sessionID: string
    readonly text: string
    readonly delivery?: Delivery
    readonly metadata?: Record<string, unknown>
  }): Promise<{ readonly id: string; readonly sessionID: string; readonly time: { readonly created: number } }>
  context(input: { readonly sessionID: string }): Promise<readonly SessionMessageRow[]>
}

export interface PeerSessionClient {
  list(input?: {
    readonly limit?: number
    readonly order?: "asc" | "desc"
    readonly archived?: boolean
  }): Promise<{ readonly data: readonly SessionRow[] }>
  get(input: { readonly sessionID: string }): Promise<SessionRow>
  prompt(input: {
    readonly sessionID: string
    readonly text: string
    readonly delivery?: Delivery
    readonly metadata?: Record<string, unknown>
  }): Promise<{ readonly id: string; readonly sessionID: string; readonly time: { readonly created: number } }>
  context(input: { readonly sessionID: string }): Promise<readonly SessionMessageRow[]>
}

export interface IntercomPeer {
  readonly id: string
  readonly url: string
  readonly sessions: PeerSessionClient
}

export interface IntercomStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface IntercomOptions {
  /** Stable ID used to address this OpenCode host from configured peers. */
  readonly hostID?: string
  /** Trusted OpenCode API hosts, keyed by their stable host ID. */
  readonly peers?: Readonly<Record<string, IntercomPeer>>
  /** Which sessions `intercom_sessions` and title matching see. Defaults to `directory`. */
  readonly scope?: "directory" | "project" | "all"
  /** How many sessions to load for listing and title matching. Defaults to 100. */
  readonly limit?: number
  /** Delivery used by `intercom_send` when the caller does not choose one. Defaults to `queue`. */
  readonly defaultDelivery?: Delivery
}

export interface IntercomHost {
  readonly directory: string
  readonly projectID: string
  readonly sessions: IntercomSessions
  readonly storage: IntercomStorage
  readonly options?: IntercomOptions
}

interface AliasStore {
  byAlias: Record<string, string>
  bySession: Record<string, string>
}

export interface ResolvedSession {
  readonly id: string
  readonly hostID?: string
  readonly title?: string
  readonly alias?: string
  readonly parentID?: string
  readonly status: "working" | "idle" | "archived"
}

export interface SendResult {
  readonly target: ResolvedSession
  readonly inboxID: string
  readonly delivery: Delivery
}

export interface AskResult {
  readonly target: ResolvedSession
  readonly inboxID: string
  readonly requestID: string
}

export interface ReadResult {
  readonly session: ResolvedSession
  readonly messages: readonly {
    readonly role: "user" | "assistant" | "synthetic" | "system" | "other"
    readonly created: number
    readonly text: string
    readonly from?: string
  }[]
}

const ALIAS_KEY = "aliases"
const ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const RESERVED_ALIASES = new Set(["self", "me", "you", "all", "everyone"])
const DEFAULT_LIMIT = 100

export class IntercomError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IntercomError"
  }
}

export function statusOf(session: SessionRow): ResolvedSession["status"] {
  if (session.time.archived) return "archived"
  const busy = session.time.busy
  const idle = session.time.idle
  if (busy !== undefined && (idle === undefined || busy > idle)) return "working"
  return "idle"
}

export function shortID(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`
}

function normalizeAlias(alias: string): string {
  return alias.trim().replace(/^@/, "").toLowerCase()
}

function validateAlias(alias: string): string {
  const normalized = normalizeAlias(alias)
  if (!ALIAS_PATTERN.test(normalized)) {
    throw new IntercomError(
      `Invalid alias "${alias}". Use 1-64 characters: letters, digits, dot, underscore or dash, starting with a letter or digit.`,
    )
  }
  if (RESERVED_ALIASES.has(normalized)) {
    throw new IntercomError(`Alias "${alias}" is reserved.`)
  }
  return normalized
}

function emptyAliases(): AliasStore {
  return { byAlias: {}, bySession: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseAliases(value: unknown): AliasStore {
  if (!isRecord(value)) return emptyAliases()
  const byAlias: Record<string, string> = {}
  const bySession: Record<string, string> = {}
  if (isRecord(value.byAlias)) {
    for (const [alias, sessionID] of Object.entries(value.byAlias)) {
      if (typeof sessionID === "string" && ALIAS_PATTERN.test(alias)) byAlias[alias] = sessionID
    }
  }
  if (isRecord(value.bySession)) {
    for (const [sessionID, alias] of Object.entries(value.bySession)) {
      if (typeof alias === "string" && ALIAS_PATTERN.test(alias)) bySession[sessionID] = alias
    }
  }
  return { byAlias, bySession }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`
}

function assistantText(message: SessionMessageRow): string {
  if (!message.content) return ""
  return message.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text!.trim())
    .filter(Boolean)
    .join("\n\n")
}

function messageText(message: SessionMessageRow): string {
  if (message.type === "assistant") return assistantText(message)
  if (typeof message.text === "string") return message.text
  return ""
}

function roleOf(message: SessionMessageRow): ReadResult["messages"][number]["role"] {
  switch (message.type) {
    case "user":
      return "user"
    case "assistant":
      return "assistant"
    case "synthetic":
      return "synthetic"
    case "system":
      return "system"
    default:
      return "other"
  }
}

function intercomFrom(message: SessionMessageRow): string | undefined {
  const intercom = message.metadata?.intercom
  if (!isRecord(intercom)) return undefined
  const from = intercom.fromAlias ?? intercom.from
  return typeof from === "string" ? from : undefined
}

function clock(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function formatIncoming(input: {
  fromLabel: string
  fromID: string
  text: string
  expectsReply: boolean
  replyTo?: string
}): string {
  const replyLine = input.expectsReply
    ? `The sender is waiting for your answer. Think through the task fully first. When the final answer is ready, reply by calling intercom_send exactly once with to="${input.fromID}", replyTo="${input.replyTo}". Do not treat an intermediate thought or an ordinary assistant response as the answer.`
    : `No reply is required unless the message asks for one. If you do need to answer later, use the intercom_send tool with to="${input.fromID}".`
  return [
    `[intercom] Message from "${input.fromLabel}" (${input.fromID}), another OpenCode session.`,
    "",
    input.text,
    "",
    `--- ${replyLine}`,
  ].join("\n")
}

export function extractReply(
  messages: readonly SessionMessageRow[],
  promptID: string,
): { text: string; incomplete: boolean } | undefined {
  const index = messages.findIndex((message) => message.id === promptID)
  if (index < 0) return undefined
  const assistants = messages.slice(index + 1).filter((message) => message.type === "assistant")
  if (assistants.length === 0) return undefined

  const last = assistants[assistants.length - 1]!
  const text = assistantText(last).trim()
  if (last.finish === undefined && last.error === undefined) {
    // The session looks idle but the message is not finished. Keep waiting;
    // the caller's timeout is the final backstop.
    return undefined
  }
  if (last.error !== undefined && !text) {
    return { text: `(the target session finished with an error: ${describeError(last.error)})`, incomplete: true }
  }
  if (!text) return { text: "", incomplete: true }
  return { text, incomplete: last.finish === "error" || last.error !== undefined }
}

export function extractIntercomReply(
  messages: readonly SessionMessageRow[],
  requestID: string,
  expectedFrom: string,
): { text: string; incomplete: boolean } | undefined {
  for (const message of messages) {
    if (message.type !== "user" || !message.metadata || !isRecord(message.metadata.intercom)) continue
    const intercom = message.metadata.intercom
    if (
      intercom.kind !== "reply" ||
      intercom.requestID !== requestID ||
      intercom.from !== expectedFrom
    ) {
      continue
    }
    const body = intercom.body
    if (typeof body === "string" && body.trim()) return { text: body.trim(), incomplete: false }
    if (message.text?.trim()) return { text: message.text.trim(), incomplete: true }
  }
  return undefined
}

function describeError(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") return error.message
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export class Intercom {
  private readonly host: IntercomHost
  private readonly options: Required<
    Pick<IntercomOptions, "scope" | "limit" | "defaultDelivery">
  > &
    Pick<IntercomOptions, "hostID" | "peers">
  constructor(host: IntercomHost) {
    this.host = host
    this.options = {
      scope: host.options?.scope ?? "directory",
      limit: Math.max(1, Math.min(host.options?.limit ?? DEFAULT_LIMIT, 500)),
      defaultDelivery: host.options?.defaultDelivery ?? "queue",
      hostID: host.options?.hostID,
      peers: host.options?.peers,
    }
  }

  private async aliases(): Promise<AliasStore> {
    try {
      return parseAliases(await this.host.storage.get(ALIAS_KEY))
    } catch {
      return emptyAliases()
    }
  }

  private async saveAliases(store: AliasStore): Promise<void> {
    await this.host.storage.set(ALIAS_KEY, store)
  }

  async listSessions(): Promise<readonly SessionRow[]> {
    const input: {
      directory?: string
      project?: string
      limit?: number
      order?: "asc" | "desc"
      archived?: boolean
    } = { limit: this.options.limit, order: "desc", archived: false }
    if (this.options.scope === "directory") input.directory = this.host.directory
    if (this.options.scope === "project") input.project = this.host.projectID
    const page = await this.host.sessions.list(input)
    return page.data.filter((session) => !session.time.archived)
  }

  private resolveRow(session: SessionRow, aliases: AliasStore): ResolvedSession {
    return {
      id: session.id,
      title: session.title?.trim() || undefined,
      alias: aliases.bySession[session.id],
      parentID: session.parentID,
      status: statusOf(session),
    }
  }

  private label(resolved: ResolvedSession): string {
    const local = resolved.alias ?? resolved.title ?? shortID(resolved.id)
    return resolved.hostID ? `${resolved.hostID}/${local}` : local
  }

  private qualified(sessionID: string): string {
    return `${this.options.hostID ?? "local"}/${sessionID}`
  }

  private clientFor(hostID?: string): IntercomSessions | PeerSessionClient {
    if (!hostID || hostID === (this.options.hostID ?? "local")) return this.host.sessions
    const peer = this.options.peers?.[hostID]
    if (!peer) throw new IntercomError(`Unknown host "${hostID}". Configure it under plugins.intercom.peers.`)
    return peer.sessions
  }

  private async promptSession(input: {
    sessionID: string
    hostID?: string
    text: string
    delivery: Delivery
    metadata: Record<string, unknown>
  }) {
    return this.clientFor(input.hostID).prompt({
      sessionID: input.sessionID,
      text: input.text,
      delivery: input.delivery,
      metadata: input.metadata,
    })
  }

  async setAlias(sessionID: string, alias: string | undefined): Promise<string | undefined> {
    const store = await this.aliases()
    const previous = store.bySession[sessionID]
    if (previous) {
      delete store.byAlias[previous]
      delete store.bySession[sessionID]
    }
    if (alias === undefined || alias.trim() === "") {
      await this.saveAliases(store)
      return undefined
    }
    const normalized = validateAlias(alias)
    const owner = store.byAlias[normalized]
    if (owner && owner !== sessionID) {
      throw new IntercomError(
        `Alias "${normalized}" is already used by session ${owner}. Pick another alias or clear that session's alias first.`,
      )
    }
    store.byAlias[normalized] = sessionID
    store.bySession[sessionID] = normalized
    await this.saveAliases(store)
    return normalized
  }

  async aliasFor(sessionID: string): Promise<string | undefined> {
    return (await this.aliases()).bySession[sessionID]
  }

  private async describeSession(sessionID: string): Promise<ResolvedSession | undefined> {
    try {
      const row = await this.host.sessions.get({ sessionID })
      return this.resolveRow(row, await this.aliases())
    } catch {
      return undefined
    }
  }

  async resolve(reference: string, callerID: string, options: { allowSelf?: boolean } = {}): Promise<ResolvedSession> {
    const raw = reference.trim().replace(/^["'`]|["'`]$/g, "")
    if (!raw) throw new IntercomError("Session reference is empty. Pass an alias, title, or session ID.")

    const separator = raw.indexOf("/")
    if (separator > 0) {
      const hostID = raw.slice(0, separator)
      const sessionID = raw.slice(separator + 1)
      if (!sessionID) throw new IntercomError(`Session reference "${raw}" has no session ID after the host name.`)
      if (hostID === (this.options.hostID ?? "local")) {
        const local = await this.describeSession(sessionID)
        if (local) return local
      } else {
        const peer = this.options.peers?.[hostID]
        if (!peer) throw new IntercomError(`Unknown host "${hostID}". Configure it under plugins.intercom.peers.`)
        try {
          const row = await peer.sessions.get({ sessionID })
          return { ...this.resolveRow(row, emptyAliases()), hostID }
        } catch (error) {
          throw new IntercomError(`Could not reach session "${sessionID}" on host "${hostID}": ${describeError(error)}`)
        }
      }
    }

    if (/^(self|me|@self|@me)$/i.test(raw)) {
      if (!options.allowSelf) throw new IntercomError("A session cannot send a message to itself.")
      const self = await this.describeSession(callerID)
      if (self) return self
      throw new IntercomError(`Could not read the current session (${callerID}).`)
    }

    const aliases = await this.aliases()
    const aliasID = aliases.byAlias[normalizeAlias(raw)]
    if (aliasID) {
      const aliased = await this.describeSession(aliasID)
      if (aliased) return aliased
    }

    const sessions = await this.listSessions()
    const lowered = raw.toLowerCase()
    const byID = sessions.find((session) => session.id === raw)
    if (byID) return this.resolveRow(byID, aliases)

    const idMatches = sessions.filter(
      (session) => session.id.toLowerCase().startsWith(lowered) || session.id.toLowerCase().endsWith(lowered),
    )
    if (idMatches.length === 1) return this.resolveRow(idMatches[0]!, aliases)

    const titleExact = sessions.filter((session) => (session.title ?? "").trim().toLowerCase() === lowered)
    if (titleExact.length === 1) return this.resolveRow(titleExact[0]!, aliases)

    const titleMatches = sessions.filter((session) => (session.title ?? "").toLowerCase().includes(lowered))
    if (titleMatches.length === 1) return this.resolveRow(titleMatches[0]!, aliases)

    const candidates = [...idMatches, ...titleMatches].filter(
      (session, index, all) => all.findIndex((other) => other.id === session.id) === index,
    )
    if (candidates.length > 1) {
      const list = candidates
        .slice(0, 10)
        .map((session) => `  - ${session.title?.trim() || "(untitled)"} — ${session.id}`)
        .join("\n")
      throw new IntercomError(`Session reference "${raw}" is ambiguous. Matches:\n${list}\nUse the full session ID.`)
    }

    // The reference may be a session outside the listing scope; try it directly.
    const outside = await this.describeSession(raw)
    if (outside) return outside

    throw new IntercomError(
      `No session matches "${raw}". Use intercom_sessions to see the sessions available here.`,
    )
  }

  async list(callerID: string, options: { includeChildren?: boolean } = {}): Promise<string> {
    const [sessions, aliases] = await Promise.all([this.listSessions(), this.aliases()])
    const visible = options.includeChildren === true ? sessions : sessions.filter((session) => !session.parentID)
    if (visible.length === 0 && Object.keys(this.options.peers ?? {}).length === 0) {
      return `No sessions found in ${this.options.scope === "directory" ? this.host.directory : "this project"}.`
    }
    const caller = await this.describeSession(callerID)
    const lines = visible.map((session) => {
      const resolved = this.resolveRow(session, aliases)
      const flags: string[] = []
      if (session.id === callerID) flags.push("you")
      if (session.parentID) flags.push(`child of ${shortID(session.parentID)}`)
      const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : ""
      const name = resolved.alias ? `@${resolved.alias}` : "(no alias)"
      const title = resolved.title ?? "(untitled)"
      return `- ${name} (${resolved.status}) — ${title} — ${resolved.id}${suffix}`
    })
    const selfLine = caller
      ? `You are ${caller.alias ? `@${caller.alias}` : "(no alias)"} — ${caller.title ?? "(untitled)"} — ${caller.id}.\n`
      : ""
    const remote = await Promise.all(
      Object.values(this.options.peers ?? {}).map(async (peer) => {
        try {
          const page = await peer.sessions.list({ limit: this.options.limit, order: "desc", archived: false })
          const rows = page.data.filter(
            (session) => !session.time.archived && (options.includeChildren === true || !session.parentID),
          )
          return rows.map((session) => {
            const status = statusOf(session)
            return `- ${peer.id}/${session.id} (${status}) — ${session.title?.trim() || "(untitled)"} — ${session.id}`
          })
        } catch (error) {
          return [`- ${peer.id}: unavailable (${describeError(error)})`]
        }
      }),
    )
    const remoteLines = remote.flat()
    const total = visible.length + remoteLines.filter((line) => !line.includes(": unavailable (")).length
    const localLines = lines.length ? lines.join("\n") : "(no local sessions)"
    const remoteSection = remoteLines.length ? `\nRemote hosts:\n${remoteLines.join("\n")}` : ""
    return `${selfLine}${total} session${total === 1 ? "" : "s"} (scope: ${this.options.scope}):\n${localLines}${remoteSection}\n\nAddress local sessions by alias, title, or ID. Address remote sessions as host/sessionID. Set your own alias with intercom_name.`
  }

  async send(input: {
    callerID: string
    to: string
    message: string
    delivery?: Delivery
    replyTo?: string
  }): Promise<SendResult> {
    const text = input.message.trim()
    if (!text) throw new IntercomError("Message is empty.")
    const target = await this.resolve(input.to, input.callerID)
    if (target.id === input.callerID && (!target.hostID || target.hostID === (this.options.hostID ?? "local"))) {
      throw new IntercomError("A session cannot send a message to itself.")
    }

    const fromAlias = await this.aliasFor(input.callerID)
    const fromLabel = fromAlias ?? (await this.describeSession(input.callerID))?.title ?? shortID(input.callerID)
    const delivery = input.replyTo ? "steer" : (input.delivery ?? this.options.defaultDelivery)
    const from = this.qualified(input.callerID)

    const inbox = await this.promptSession({
      sessionID: target.id,
      hostID: target.hostID,
      text: formatIncoming({
        fromLabel,
        fromID: from,
        text,
        expectsReply: false,
      }),
      delivery,
      metadata: {
        intercom: {
          kind: input.replyTo ? "reply" : "message",
          ...(input.replyTo ? { requestID: input.replyTo } : {}),
          from,
          fromAlias,
          to: target.hostID ? `${target.hostID}/${target.id}` : target.id,
          ...(input.replyTo ? { body: text, replyTo: input.replyTo } : {}),
          createdAt: Date.now(),
        },
      },
    })

    return { target, inboxID: inbox.id, delivery }
  }

  async create(input: {
    callerID: string
    title?: string
    agent?: string
    parent?: string
  }): Promise<ResolvedSession> {
    const title = input.title?.trim() || undefined
    const agent = input.agent?.trim() || undefined
    const parent = input.parent?.trim()
      ? await this.resolve(input.parent, input.callerID, { allowSelf: true })
      : undefined
    if (parent?.hostID && parent.hostID !== (this.options.hostID ?? "local")) {
      throw new IntercomError("A new session can only be created under a parent session on this host.")
    }
    const created = await this.host.sessions.create({
      title,
      agent,
      parentID: parent?.id,
      location: { directory: this.host.directory },
    })
    return this.resolveRow(created, await this.aliases())
  }

  formatCreate(session: ResolvedSession): string {
    return [
      `Created session ${session.title ? `"${session.title}" ` : ""}(${session.id}).`,
      session.parentID ? `Parent: ${session.parentID}.` : "It is an independent session.",
      `Address it with intercom_send or intercom_ask using "${session.id}".`,
      "Set a short alias from inside that session with intercom_name.",
    ].join(" ")
  }

  async ask(input: {
    callerID: string
    to: string
    message: string
  }): Promise<AskResult> {
    const text = input.message.trim()
    if (!text) throw new IntercomError("Message is empty.")
    const target = await this.resolve(input.to, input.callerID)
    if (target.id === input.callerID && (!target.hostID || target.hostID === (this.options.hostID ?? "local"))) {
      throw new IntercomError("A session cannot ask itself.")
    }

    const fromAlias = await this.aliasFor(input.callerID)
    const fromLabel = fromAlias ?? (await this.describeSession(input.callerID))?.title ?? shortID(input.callerID)
    const requestID = `req_${crypto.randomUUID()}`

    const inbox = await this.promptSession({
      sessionID: target.id,
      hostID: target.hostID,
      text: formatIncoming({
        fromLabel,
        fromID: this.qualified(input.callerID),
        text,
        expectsReply: true,
        replyTo: requestID,
      }),
      // Queue, so an in-flight turn in the target is never interrupted.
      delivery: "queue",
      metadata: {
        intercom: {
          kind: "question",
          requestID,
          from: this.qualified(input.callerID),
          fromAlias,
          to: target.hostID ? `${target.hostID}/${target.id}` : target.id,
          createdAt: Date.now(),
        },
      },
    })

    return { target, inboxID: inbox.id, requestID }
  }

  async read(input: {
    callerID: string
    session?: string
    limit?: number
    assistantOnly?: boolean
  }): Promise<ReadResult> {
    const target = input.session
      ? await this.resolve(input.session, input.callerID, { allowSelf: true })
      : (await this.describeSession(input.callerID)) ?? {
          id: input.callerID,
          status: "idle" as const,
        }
    const limit = Math.max(1, Math.min(input.limit ?? 10, 50))
    const messages = await this.clientFor(target.hostID).context({ sessionID: target.id })
    const selected = messages
      .filter((message) => {
        if (input.assistantOnly === true) return message.type === "assistant"
        return ["user", "assistant", "synthetic", "system"].includes(message.type)
      })
      .slice(-limit)
      .map((message) => {
        const text = messageText(message).trim()
        return {
          role: roleOf(message),
          created: message.time.created,
          text: truncate(text || "(no text)", 4000),
          from: intercomFrom(message),
        }
      })
      .filter((message) => message.text !== "(no text)")
    return { session: target, messages: selected }
  }

  formatSend(result: SendResult): string {
    return `Message delivered to ${this.label(result.target)} (${result.target.id}) with delivery="${result.delivery}". Inbox item: ${result.inboxID}.${
      result.delivery === "queue" ? " It will be processed after the target's current turn." : ""
    }`
  }

  formatAsk(result: AskResult): string {
    return `Question delivered to ${this.label(result.target)} (${result.target.id}). The current turn continues without waiting. The target will send the final answer back as a separate intercom message. Request: ${result.requestID}.`
  }

  formatRead(result: ReadResult): string {
    if (result.messages.length === 0) {
      return `No messages found in ${this.label(result.session)} (${result.session.id}).`
    }
    const lines = result.messages.map((message) => {
      const sender = message.from ? ` from ${message.from}` : ""
      return `[${clock(message.created)}] ${message.role}${sender}:\n${message.text}`
    })
    return `Recent messages in ${this.label(result.session)} (${result.session.id}):\n\n${lines.join("\n\n")}`
  }

  formatName(sessionID: string, alias: string | undefined): string {
    if (!alias) return `Cleared the intercom alias for this session (${sessionID}).`
    return `This session is now addressable as @${alias} (${sessionID}).`
  }
}
