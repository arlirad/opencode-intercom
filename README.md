# OpenCode Intercom

**OpenCode Intercom** is an OpenCode v2 plugin that lets independent OpenCode
sessions communicate with each other. It adds tools for discovering sessions,
delivering prompts, waiting for replies, reading history, and creating new
sessions.

Messages are delivered through OpenCode's native session API. The receiving
session gets a normal user prompt and runs its regular agent loop, including
its configured tools, permissions, model, and instructions.

## Features

- **Session discovery**: list sessions with aliases, titles, IDs, and status.
- **Direct messaging**: send a prompt to another session without waiting.
- **Request and reply**: ask another session a question and wait for its final
  assistant response.
- **Named sessions**: assign short aliases such as `backend` or `reviewer`.
- **Session creation**: create independent or child sessions with a title and
  selected agent.
- **History inspection**: read recent user, assistant, synthetic, and system
  messages.
- **Native delivery**: use OpenCode's `session.prompt` API instead of files,
  polling databases, or an external broker.
- **Deadlock protection**: reject simple A-waits-for-B / B-waits-for-A
  question cycles.
- **Persistent aliases**: store aliases in OpenCode plugin storage.

## Requirements

- OpenCode v2
- Node.js 20 or newer
- npm

The plugin is tested against OpenCode `2.3.0`.

## Installation

### Local plugin

Clone the repository:

```bash
git clone https://github.com/arlirad/opencode-intercom
```

Add the plugin to the global OpenCode configuration in
`~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-intercom",
      "options": {
        "scope": "all"
      }
    }
  ]
}
```

OpenCode watches its configuration and reloads plugins automatically. You can
also run:

```bash
opencode reload
```

The plugin can be installed project-locally by adding the same entry to a
project `opencode.jsonc`.

### npm package

The package is structured for npm publishing:

```bash
npm install opencode-intercom
```

Then use `"opencode-intercom"` as the plugin entry in `opencode.jsonc`.

## Tools

### `intercom_sessions`

Lists sessions visible under the configured scope.

```text
intercom_sessions({ includeChildren: true })
```

By default, child sessions are omitted from the output. Use
`includeChildren: true` to include them.

### `intercom_name`

Assigns or clears the alias of the current session:

```text
intercom_name({ name: "backend" })
intercom_name({ name: "" })
```

Aliases are local to the OpenCode plugin storage and must be unique. Allowed
characters are letters, digits, `.`, `_`, and `-`.

### `intercom_send`

Delivers a message and returns as soon as OpenCode admits it into the target
session:

```text
intercom_send({
  to: "backend",
  message: "Please check the API contract."
})
```

The target can be an alias, full session ID, or unambiguous title. Delivery is
`queue` by default:

```text
intercom_send({
  to: "backend",
  message: "This is urgent.",
  delivery: "steer"
})
```

- `queue` waits until the target finishes its current turn.
- `steer` delivers the prompt while steering the current turn.

### `intercom_ask`

Sends a question without blocking the current agent turn. The target is told to
think through the task and send the final answer explicitly with
`intercom_send`:

```text
intercom_ask({
  to: "reviewer",
  message: "Are these changes safe to merge?"
})
```

The target is instructed to think through the question completely and then call:

```text
intercom_send({
  to: "<sender session ID>",
  message: "<final answer>",
  replyTo: "<token from the incoming question>"
})
```

Intermediate assistant messages and partial thoughts are not treated as the
answer. `intercom_ask` returns immediately with a request ID. The final reply
is delivered later to the asking session as a separate intercom message.
There is no wait timeout because the caller is never blocked.

### `intercom_read`

Reads recent messages from the current or another session:

```text
intercom_read({
  session: "backend",
  limit: 10,
  assistantOnly: true
})
```

### `intercom_create`

Creates a new session:

```text
intercom_create({
  title: "API worker",
  agent: "build"
})
```

To create a child session:

```text
intercom_create({
  title: "Frontend review",
  agent: "reviewer",
  parent: "main"
})
```

The tool returns the new session ID. The new session starts idle; use
`intercom_send` to give it work.

## Configuration

Plugin options are supplied using the object form in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-intercom",
      "options": {
        "scope": "all",
        "limit": 100,
        "defaultDelivery": "queue"
      }
    }
  ]
}
```

- `scope`: session visibility, either `directory`, `project`, or `all`.
  Default: `directory`.
- `limit`: maximum number of sessions loaded when resolving names. Default:
  `100`, maximum: `500`.
- `defaultDelivery`: default delivery for `intercom_send`, either `queue` or
  `steer`. Default: `queue`.

Use `scope: "all"` when sessions from different projects need to communicate.

### Inter-host peers

Each OpenCode host needs a stable ID and a peer entry for every other host.
Use the same pair of IDs on both sides:

```jsonc
// Host A
{
  "plugins": [
    {
      "package": "opencode-intercom",
      "options": {
        "hostID": "workstation",
        "peers": {
          "build-server": {
            "url": "https://build-server.example:4096",
            "passwordEnv": "OPENCODE_BUILDSERVER_PASSWORD"
          }
        }
      }
    }
  ]
}
```

```jsonc
// Host B
{
  "plugins": [
    {
      "package": "opencode-intercom",
      "options": {
        "hostID": "build-server",
        "peers": {
          "workstation": {
            "url": "https://workstation.example:4096",
            "passwordEnv": "OPENCODE_WORKSTATION_PASSWORD"
          }
        }
      }
    }
  ]
}
```

Set each password in the environment of the OpenCode server process. The
optional `username` defaults to `opencode`. For a quick local setup, a direct
password is also supported:

```jsonc
{
  "hostID": "workstation",
  "peers": {
    "build-server": {
      "url": "https://build-server.example:4096",
      "username": "opencode",
      "password": "mocne-haslo"
    }
  }
}
```

When both `passwordEnv` and `password` are present, `passwordEnv` takes
precedence. Peer URLs must use HTTPS, except for `localhost` connections.
Expose the OpenCode API only on a trusted network such as a VPN, and enable
server authentication.

Address a remote session as `hostID/sessionID`, for example:

```text
intercom_send({
  to: "build-server/ses_abc123",
  message: "Please run the release build."
})
```

`intercom_sessions` lists sessions from configured peers. `intercom_ask` uses
the same qualified route for its asynchronous reply, so the remote host must
also configure the originating host as a peer.

## Message model

The plugin calls OpenCode's native session methods:

```text
ctx.session.prompt(...)
ctx.session.context(...)
ctx.session.wait(...)
ctx.session.create(...)
```

It does not write messages to the database and does not run a second transport
layer. Each delivered message includes a small `[intercom]` envelope identifying
the sender and whether a reply is expected.

`intercom_send` is fire-and-forget. `intercom_ask` is also non-blocking: it
queues a question and returns a per-request token. The target's matching
`intercom_send` reply is steered into the asking session as a separate message.

## Development

```bash
npm install
npx tsc --noEmit
bun test
```

The implementation is split into:

- `src/index.ts`: OpenCode plugin registration and tool definitions.
- `src/intercom.ts`: session resolution, delivery, waiting, aliases, and
  formatting.
- `test/intercom.test.ts`: unit tests using a fake OpenCode session host.

## License

MIT. See [LICENSE](LICENSE).
