# Pi Intercom

English | [中文](README.zh-CN.md)

Direct 1:1 messaging between Pi sessions on the same machine. This repository is the maintained `chenhaoxiang/pi-intercom` fork of the upstream intercom extension.

> Fork repository: <https://github.com/chenhaoxiang/pi-intercom>
>
> Use **pi-intercom** for one-to-one conversations. Use [pi-messenger](https://github.com/chenhaoxiang/pi-messenger) for shared presence, reservations, and Crew workflows.

## Releases and branch policy

The current source candidate is **0.20.0-fork.1**, based on community **0.20.0** (`7e1fc99`). It integrates Rex terminal host support, top-level `projectPlacement`, `noWakeDelayMs`, Escape-safe busy message delivery, broker stability hardening, and cross-machine SSH diagnostics, while retaining the fork's default `inboundTrigger: "replies"`, durable ask/reply, scoped routing, wake policy, runtime-version, and structured `NOT_SENT`/`UNKNOWN` contracts; the released **0.19.0-fork.2** remains the installation/rollback reference until this candidate is reviewed and published. Verify the matching immutable Release before installation. Fork releases use `<community-version>-fork.<revision>`; the fork revision increases without pretending to be a new upstream release.

- `main`: our maintained integration and release branch, including fork fixes.
- `upstream-main`: an exact mirror of the community's `main`, with no fork commits. Never install from this branch.
- Changes enter `main` through reviewed pull requests; existing branches and history are retained.

Install the matching reproducible release only after verifying its immutable Release exists (source candidacy is not publication):

```bash
pi install git:github.com/chenhaoxiang/pi-intercom@v0.20.0-fork.1
```

[GitHub Releases](https://github.com/chenhaoxiang/pi-intercom/releases) include the installable package tarball, a provenance manifest, and `SHA256SUMS`. These GitHub releases are not npm publications under the upstream author's namespace. See [release maintenance](docs/releasing.md) for asset installation and future releases.

## Install this fork

```bash
pi install git:github.com/chenhaoxiang/pi-intercom@main
```

Restart Pi or run `/reload` after installation. Pin a reviewed commit when reproducibility matters:

```bash
pi install git:github.com/chenhaoxiang/pi-intercom@<reviewed-commit>
```

The extension auto-starts or reconnects to a small local broker when the first enabled session connects. There is no remote service and no network listener in the normal macOS/Linux path.

## Quick start

Name the current session so peers can address it reliably:

```text
/alias planner
```

Open the picker with **Alt+M** or `/intercom`, or use the tool directly:

## Quick Start

### From the Keyboard

Press **Alt+M** or type `/intercom` to open the session list overlay:

1. **Select a session** — Use arrow keys to pick a target session
2. **Compose message** — Write your message in the compose overlay
3. **Send** — Press Enter to send, Escape to cancel

Press **h** on a highlighted session to hand this session over to it instead (see [Workflow: Handing Over a Session](#workflow-handing-over-a-session)).

### From the Agent

The agent can list sessions and send messages using the `intercom` tool. Tool calls and results render as compact transcript rows so send/ask/reply flows are easy to scan. A recipient addressed by ID shows by its session name. Use `/intercom-id` to insert a handoff snippet for the current session's stable intercom target into the editor. For common patterns like planner-worker delegation, the bundled `pi-intercom` skill provides copy-paste ready examples:

```typescript
// List active sessions
intercom({ action: "list" })
intercom({ action: "send", to: "worker", message: "Please check the parser edge cases.", wake: true })
intercom({ action: "ask", to: "planner", message: "Which compatibility behavior should I preserve?" })
intercom({ action: "reply", replyTo: "message-id", message: "Use the existing behavior; add a regression test." })
// Send to a visible peer session in another codebase, opening a Herdr or Rex project pane if needed
intercom({
  action: "send",
  cwd: "/Users/me/projects/billing",
  openProjectPaneIfMissing: true,
  message: "Let's discuss the billing retry design in this repo."
})
// Check connection status
intercom({ action: "status" })
```

`send` is fire-and-forget. `ask` requires a currently connected target and waits for a reply, returning that reply as the tool result. A disconnected target fails immediately instead of leaving a blocking request queued.

Intercom rejects malformed parameter combinations before connecting or sending. If it returns JSON `code: "E_INTERCOM_INVALID_PARAMETERS"` with `state: "NOT_SENT"`, apply the listed correction once without changing the intended action. Omit unused fields; `replyTo` must be an exact inbound ask message ID. The model-call boundary removes omission tokens from unrelated read-only fields and non-sensitive optional fields before validation, but routing IDs (`replyTo`, `messageId`, `supersedes`, `retryOf`, and `escalateTo`) remain fail-closed; direct/codemode callers must omit fields themselves. Strings such as `"unused"` or `":omit"` are never valid IDs.

For a handoff, use the overlay's `h` key or:

```ts
intercom({ action: "handover", to: "worker", message: "Continue from the current plan and verify the remaining tests." })
```

## Runtime versions and safe convergence

`list` / `list-cwd` show self-reported loaded Intercom versions; `status` distinguishes this extension from the separate broker runtime. Old clients/brokers may report no version: that is **unknown**, not proof they are current or old. Authored messages carry additive version metadata without changing their text or wake intent, including through retained legacy brokers.

At an existing tool invocation or inbound message, a newer selected/peer-reported version can produce one bounded local advice, never another model turn. The sender may also receive a one-time hint to ask an older/unknown peer AI to check its runtime through one ordinary authorized message. Prefer the reviewed current installation, but preserve active work/children and arrange reload/restart only at a safe idle point. Reports are advisory, not update authority or proof of hot loading. No automatic install/reload, background version polling or broker termination is added. Other packages need their own version evidence.

A healthy legacy shared broker is deliberately reused; new source on disk does not activate its mailbox-lifetime fix. A coordinated idle restart remains a separate operation, not something a peer message may force.

## What the fork maintains

On Pi 0.87 and later, busy interactive messages wait outside Pi's steering queue so Escape, Alt+Up, or session-tree navigation does not drop them; actionable messages continue at the turn boundary (`agent_before_settle`), while context-only messages under `inboundTrigger: "replies"` or `"never"` stay in context without triggering an extra turn.

A sender can mark a `send` as information only with `noWake: true` (`--no-wake` in the CLI). An idle recipient then gets the message in its transcript without starting a turn, and the model reads it with the recipient's next turn. A recipient's `noWakeDelayMs` setting (see Configuration) gives such a message a late wake. Busy recipients get it the same way as any other message. Asks and replies, including a `send` that answers a pending ask, always wake the recipient, and `inboundTrigger: "replies"` or `"never"` still applies as configured.

In fullscreen mode, a plain left-click anywhere on an intercom message expands or collapses just that message; click again to undo. Only the display changes, not the message content, what the model sees, or session history. Dragging to select text, clicking links, wheel scrolling, and double- or triple-click word and line selection keep working and do not toggle the message, though the first click of a rapid double-click can. Regular mode leaves mouse input to the terminal.

Ctrl+O still expands or collapses every message and clears per-message choices. Those choices are not saved: reloading, resuming, or forking a session, or anything that rebuilds the whole transcript, returns each message to the Ctrl+O state.


The fork keeps the original intercom UX and adds reliability boundaries needed for long-running local Pi sessions:

- community 0.18.1 keeps the Pi 1.2+ idle-wake notice concise; community 0.18.0 added virtual-model handovers, unique-name-prefix diagnostics, accurate queued/expired receipts and mailbox-aware broker lifetime;
- retained community 0.17.1 fixes: Windows state persistence, bounded stalled-peer queues and ask-preferred bare replies, retaining 0.17.0 pool isolation, receiver-confirmed delivery and reconnect behavior;
- durable `ask` / `reply` routing across broker restarts and Pi reloads; if a sender loses the original delivery receipt, a same-ID replay remains an unconfirmed outcome and a retry must use a new message ID;
- explicit message IDs, sender sequences, timestamps, delivery states, and reply hints;
- bounded duplicate delivery: a message is injected at most once per receiving session;
- explicit cancellation and same-sender supersede operations instead of unsafe automatic retries;
- optional routing scopes with `PI_INTERCOM_SCOPE_ID`, so scoped and unscoped sessions cannot cross the boundary;
- restart-stable addressing with `stableId` or `PI_INTERCOM_STABLE_ID`; since 0.17.0, each live session needs a distinct stable ID—if older config shared one `stableId`, set a per-session `PI_INTERCOM_STABLE_ID` and close all Pi sessions once after upgrading;
- liveness heartbeats and automatic reconnect when a broker disappears;
- `busyDelivery: "steer"` or `"human-first"` for choosing how peer messages enter a busy interactive session;
- a Pi-subagents bridge that exposes `contact_supervisor` only to delegated children carrying the bridge metadata.

Incoming messages can be configured to trigger a turn immediately, only for replies, or never. Held messages remain observable and end with an explicit terminal state such as `cancelled`, `superseded`, `acknowledged`, or `expired` rather than disappearing silently.

## Delivery model

Each enabled session registers with the local broker. The broker routes messages by stable session ID, name, ID prefix, or an explicitly scoped working directory. Only connected intercom sessions appear in `list`; an arbitrary open Pi process is not implicitly addressable.

The normal transport is local IPC:

- Unix socket on macOS/Linux;
- named pipe on Windows;
- an explicit localhost TCP escape hatch only when configured for an environment that cannot use named pipes.

The broker auto-spawns on first use, exits after its idle window only when the mailbox is empty, and is protected by a spawn lock. Clients use the existing reconnect path when the broker restarts. Cross-machine delivery, when enabled through an explicitly selected Herdr machine, relays through SSH; ordinary local sends never fall back to remote discovery.

## Configuration

Global state and configuration live under:

```text
~/.pi/agent/intercom/
```

When `PI_CODING_AGENT_DIR` is set, the extension uses `$PI_CODING_AGENT_DIR/intercom` instead. The directory contains the broker socket/pipe, PID and lock state, queued mailbox data, and `config.json`.

Useful settings include:

```json
{
  "inboundTrigger": "replies",
  "busyDelivery": "steer",
  "replyHint": true,
  "confirmSend": false,
  "stableId": "planner"
}
```

- `inboundTrigger`: `replies` by default; `always` preserves legacy wake-on-every-message behavior, and `never` disables automatic turns. Protocol-aware ordinary `send` messages are context-only unless `wake: true`; asks/replies still wake. Unmarked legacy senders retain implicit wake so an old task handoff is not silently ignored. New clients stamp `wakeProtocol: 1`; explicit `wake: false` wins over both defaults.
- `noWakeDelayMs`: optional milliseconds an idle session waits before a `noWake` message starts a turn if no turn has read it yet (`inboundTrigger` still applies; unset disables delayed wake).
- A send result distinguishes `attention: "context_only"` from `"wake_requested"`; collapsed tool results and inbound cards display that intent too. `status` with a `messageId` performs a bounded broker status query and includes the latest receiver receipt when retained; missing or ambiguous records are explicitly `UNKNOWN`. Neither transport delivery, injection, an idle roster status, nor an exact reply proves task start or completion. See [bounded failure semantics](docs/maintenance/2026-10-27-bounded-failure-semantics.md), [attention display](docs/maintenance/2026-10-20-attention-display.md), and [mixed-version compatibility](docs/maintenance/2026-10-18-legacy-wake-compatibility.md).
- `busyDelivery`: `steer` for prompt delivery (waiting outside Pi's steering queue on Pi 0.87+ so Escape does not drop it), or `human-first` to wait for a safe turn boundary. This only controls delivery while busy; it does not turn ordinary status messages into new work.
- `projectPlacement`: `"pane"` (beside caller, default), `"tab"` (new Herdr app tab or Rex window), or `"space"` (Herdr space or Rex session). `herdr.projectPlacement` remains supported in the Herdr app when `projectPlacement` is unset.
- `stableId`: optional restart-stable session identity; use a distinct value per live session; after upgrading from 0.16.x, close all Pi sessions once if they previously shared one value;
- `confirmSend`: require UI confirmation for outbox requests;
- `status`: append a custom status suffix without replacing Pi's lifecycle status.

The default blocking `ask` timeout is 10 minutes. Override it with a positive value:

```bash
export PI_INTERCOM_ASK_TIMEOUT_MS=600000
```

For one bounded request, pass `timeoutMs` to `ask`. A timeout returns `state: "UNKNOWN"`, keeps execution/completion unknown, and never replays the original ask. An explicit `escalateTo` target may receive one new `wake:true` status notification for takeover review; it is not an automatic business-action retry.

The CLI supports `--no-wake` for local information-only sends. Asks, replies and sends that answer a pending ask always wake the recipient.

```ts
intercom({
  action: "ask",
  to: "primary-owner",
  message: "Check the authorized artifact",
  timeoutMs: 30000,
  escalateTo: "backup-owner",
})
```

For retained local socket deliveries, `status` with `messageId` also returns optional `details.relations` (version 1): `senderSessionId`, `recipientSessionId`, optional `supersedes` / `supersededBy` / `replyTo` / `lateReplyTo`, and `replyCorrelation` (`none`, `matched`, `late`, `unknown`). These are exact broker routing IDs, not necessarily native Pi session IDs. `matched` means the broker consumed that exact reply edge after its existing delivery check; `late` means the old edge was already closed and the content was retained as a normal message. Neither means the answer was applied or approved, and a late reply does not answer the replacement question.

The projection includes no message/answer text or paths, rejects inconsistent/unsupported shapes and only exposes 1–128-character ASCII reference IDs (`A–Z`, `a–z`, digits, `.`, `_`, `:`, `-`, with no `..`). It does not change query ownership or add a query/event. Older brokers/extensions, missing records, mailbox-only routes and unsafe reference shapes leave relations unavailable/unknown; no history scan or inference fills the gap. Both the new broker and extension must be loaded for the structured tool projection. Never restart the shared broker just to activate this metadata.

The independent CLI status query is also available:

```bash
pi-intercom status --message-id <message-id> --json
```

Other runtime controls include `PI_INTERCOM_SCOPE_ID`, `PI_INTERCOM_STABLE_ID`, `PI_INTERCOM_LIVENESS_INTERVAL_MS`, `PI_INTERCOM_LIVENESS_TIMEOUT_MS`, and the bounded client send timeout `PI_INTERCOM_SEND_TIMEOUT_MS` (maximum 10 seconds).

Invalid configuration fails closed for inbound broker auto-triggering by using `inboundTrigger: "never"` until the file is corrected.

For native cross-machine `send`, address the session as `reviewer@workstation` (or a full session UUID followed by `@workstation`). pi-intercom finds the session on that machine and relays the message through SSH while every broker remains local-only. Herdr is optional. If `workstation` is an enabled saved Herdr machine, its Herdr agent list is checked first and its saved SSH target is used. Otherwise, or if Herdr is not installed, `workstation` is used as an SSH host name (`~/.ssh/config` aliases work). Sessions that Herdr does not list are found by running `<crossMachine.remoteCommand> list --json` (default `pi-intercom list --json`) on the machine. Those SSH connections run in batch mode, so they need key or agent authentication and a known host key; a password or host-key prompt fails instead of waiting. Ordinary local targets never fall back to remote discovery, and disabled Herdr machines and malformed addresses fail closed.

The relay carries structured SSH-asserted origin metadata. Incoming headers render `From worker@laptop · unverified cross-machine` and provide a new-message `send` hint to that address. This identity is not cryptographically verified: anyone with SSH access that can invoke the relay can claim it. Cross-machine `ask`, `replyTo`, attachments, supersede, retry, `noWake`, cwd/project-pane routing, and lifecycle actions are not supported in v1.

Discovery and delivery are bounded by five-second and fifteen-second timeouts respectively. Remote hosts must provide a compatible `pi-intercom relay` command. Non-interactive SSH often has a minimal `PATH`; set the trusted global `crossMachine.remoteCommand` to an absolute command when needed. Unknown relay versions produce an upgrade error; ssh, PATH and timeout failures say what went wrong and whether the message may have arrived.

## Herdr/Rex locations, filters and attachments

`list` can be narrowed to one Herdr workspace/tab or Rex session/window, using the bracketed IDs it shows:
`intercom({ action: "list", workspaceId: "ws-…" })` or `tabId: "tab-…"`. Sessions without a current
host location are left out. Project panes work under the Herdr TUI, the Herdr desktop app
(`herdr-app` + `herdr-core`), and Rex (`REX_BLOCK`); open-project-pane sends use `cwd` as before, with
placement configurable via `projectPlacement`.

`toolExposure: "deferred"` registers the intercom tool only through codemode, and reply hints say so.
Explicit file attachments carry a pinned SHA-256; the receiver checks the on-disk file is unchanged
before handing it to the model and reports a mismatch instead of silently using stale bytes.

## Pi-subagents integration

When `pi-subagents` supplies bridge metadata, a delegated child receives the child-only `contact_supervisor` tool. Use:

- `need_decision` when the child is blocked on a product, API, or scope decision;
- `interview_request` when several structured answers are needed;
- `progress_update` for a meaningful plan change.

Normal sessions continue to use the regular `intercom` tool. Intercom does not replace bounded delegation: use `pi-subagents` for isolated implementation and use intercom for durable peer conversations or human-visible handoffs.

## Safety and privacy

- Messages are local by default and do not leave the machine.
- Client metadata such as cwd, model, PID, and status is display metadata, not authentication.
- Scope boundaries are exact; scoped sessions do not see unscoped sessions.
- Cancellation never pretends to remove work already injected into a Pi queue.
- Automatic retries are not performed. Author a new message and link it with `retryOf` when a retry is intended. Timeout/escalation creates a new status notification only; it does not replay the original business action.
- `delivery`, receiver receipt, wake intent, idle/busy presence, execution, and business completion are separate facts. `UNKNOWN` means the outcome is not proven; do not treat it as failure or success without reconciliation.
- Treat queued messages, session history entries, and debug/runtime files as local coordination data.

## Development

```bash
npm install
npm test
```

Tests use local fixtures and synthetic broker/session state. Do not use production credentials or private conversation data. The package is a Pi extension with a bundled local broker; installing it does not create a system daemon.

## License

MIT
