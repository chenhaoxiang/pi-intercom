# Changelog

All notable changes to the `pi-intercom` extension will be documented in this file.

## [Unreleased]

## [0.20.0-fork.1] - 2026-12-23

### Added
- Integrate community `v0.20.0` (`7e1fc99`) including Rex terminal host support, generic `hostLocation`/`hostPane` fields, top-level `projectPlacement`, `noWakeDelayMs`, Escape-safe busy message delivery (`agent_before_settle`), broker orphan/stderr/deadline hardening, held-ID automatic rejoin, and cross-machine batch-mode SSH/error diagnostics.
- Retain fork default `inboundTrigger: "replies"`, explicit `wake`/`wakeProtocol: 1` attention contract, context-only protection in `agent_before_settle`, strict native-turn version check (`supportsNativeCustomTurns`), configurable `PI_INTERCOM_SEND_TIMEOUT_MS`, structured `NOT_SENT`/`UNKNOWN` receipts, bounded follow-up/escalation options, and runtime-version advisories.

## [0.20.0] - 2026-12-21

### Highlights
- pi-intercom now works in Rex as well as Herdr: open a project beside you, hand over to it, and see where every peer runs.
- Choose where a new project session opens: beside you, in a new tab or window, or in its own space.
- Messages sent to a busy session are no longer lost when you press Escape.
- The broker is much harder to knock over: no more crashes, phantom second brokers, or sessions stuck out of sight on a dead one.
- Sends to other machines fail fast with a clear reason instead of hanging or saying "needs upgrading".

### Added
- pi-intercom works in [Rex](https://www.superlogical.com/rex/), the terminal multiplexer, as well as in Herdr. From a Pi session in a Rex terminal, sending to a project folder with no session running (`openProjectPaneIfMissing`) or `/handover ./other-project` opens a new terminal beside yours in the same Rex session, starts Pi there and delivers the message. `list` shows which Rex session, window and terminal each peer runs in, keeps up when you move a terminal, and its `workspaceId` and `tabId` filters take a Rex session or window ID. Thanks to [@maxrodrigo](https://github.com/maxrodrigo) for #234.
- `projectPlacement` in `config.json` sets where pi-intercom starts Pi for a project folder that has no session yet: `"pane"` beside your terminal (the default), `"tab"` in a new tab (Herdr app) or window (Rex), or `"space"` in its own Herdr space or Rex session (Rex shows a new session once you switch to it). The Herdr TUI, and Pi outside Herdr and Rex, can only open `"pane"`; another value fails with a message saying so. `herdr.projectPlacement` keeps working in the Herdr app when `projectPlacement` is unset. Thanks to [@maxrodrigo](https://github.com/maxrodrigo) for #234.
- `noWakeDelayMs` in `config.json`: a `noWake` message that an idle session took quietly starts a turn after that many milliseconds if nothing has read it by then. Messages that arrive in the meantime share one wake, and `inboundTrigger` still applies. Leave it unset to keep the current behavior. Thanks to [@jaedync](https://github.com/jaedync) for issue #232 and #233.

### Changed
- In the Herdr desktop app, `list` calls that run at the same time share one `herdr-app ls`, so many sessions listing at once stay fast. A later `list` still reads fresh, so a moved pane shows up right away. Thanks to [@jgautheron](https://github.com/jgautheron) for #228.
- The `intercom` tool's description now names both Herdr and Rex, so each model's cached prompt is rebuilt once after you update.

### Fixed
- A message that reached a busy session was lost if you pressed Escape or Alt+Up, or moved in the session tree, before the next turn. On Pi 0.87 and later, the message now waits outside Pi's steering queue and lands in the transcript at the next turn boundary or when the run ends, also after Escape; a run that would end first takes one more turn to read it. Escape still doesn't start a turn. Older Pi works as before. Thanks to [@jaedync](https://github.com/jaedync) for issue #231 and #233.
- The broker no longer crashes when it logs an error after the Pi session that started it has closed. That crash disconnected every session until a new broker started. Thanks to [@albertgwo](https://github.com/albertgwo) for #229.
- On a busy machine, a broker that took more than a second to answer was treated as gone, and the session failed with "Intercom broker exited before startup with code 1" for a broker that was still running. pi-intercom now gives a running broker 3 seconds and never starts a second one over it. A connection that fails from a tool call, `/intercom` or `/handover` now keeps retrying in the background instead of leaving the session offline until its next intercom call. Thanks to [@jgautheron](https://github.com/jgautheron) for #228.
- When a second broker took over, sessions left on the first one stayed connected but invisible to every other session and to `pi-intercom list` until you reloaded each one. The old broker now notices within about 5 seconds, closes its sessions and exits, so they reconnect to the live one. A stopping broker also no longer deletes the files of the broker that replaced it. Thanks to [@albertgwo](https://github.com/albertgwo) for #229.
- A send by session name, `list`, and the connection heartbeat no longer time out when Pi was busy past the deadline (for example during a long tool) but the broker's answer had already arrived. Thanks to [@jgautheron](https://github.com/jgautheron) for #228.
- A session refused because another running session holds its intercom ID now retries quietly and rejoins on its own once that ID is free, instead of staying offline until `/reload`. It still warns once. Thanks to [@rgaricano](https://github.com/rgaricano) for issue #225 and #226.
- With more than one named Herdr session on a machine, `list` showed `pane_missing` for every peer outside the Herdr session that started the broker, and the `workspaceId` and `tabId` filters couldn't find them. Each peer's location is now read from its own Herdr session. Thanks to [@avpnusr](https://github.com/avpnusr) for issue #230.
- A `name@machine` send to a machine found through Herdr could hang for 15 seconds when ssh wanted a password or a host-key answer, with the prompt fighting Pi's screen. It now fails at once, like every other pi-intercom ssh call. Thanks to [@fank](https://github.com/fank) for #248.
- A `name@machine` send whose ssh relay failed said the remote pi-intercom "needs upgrading" for almost any failure. It now says what went wrong: ssh couldn't connect or log in (with ssh's own message), `pi-intercom` or `node` couldn't run over the remote's non-interactive SSH (both with what to check), or the relay timed out. It also says whether the message may still have arrived, so you know when a retry could deliver it twice. Thanks to [@fank](https://github.com/fank) for #249.
- Finding sessions on other machines could fail after the lookup had actually succeeded, and a send that failed there was reported as possibly delivered. Both are fixed; a failed lookup now says no message was sent. Thanks to [@fank](https://github.com/fank) for #227.

## [0.19.0-fork.2] - 2026-11-27

### Fixed
- Sync the community post-0.19 fixes, including busy-headless refusal reporting (#221), disconnected-session ID routing (#220), broker heartbeat retention (#213), lifecycle-event filtering (#214) and missing send/ask field diagnostics (#215), while keeping the fork's structured NOT_SENT contract and bounded follow-up/receipt behavior.

## [0.19.0-fork.1] - 2026-11-26

### Added
- Sync the community 0.19.0 feature line while keeping the fork's bounded ask/reply, UNKNOWN, runtime-version, follow-up, Herdr and release contracts.
- Show a recipient's resolved session name in intercom tool results; duplicate names keep a unique ID prefix.
- Cache completed inline message renders, and let compose messages be edited and scrolled.
- Support the Herdr desktop app (`herdr-app` + `herdr-core`) for project panes, and optionally open panes in their own space.
- Filter `list` by Herdr workspace or tab (`workspaceId`, `tabId`).
- Pin explicit file attachments with SHA-256 on send and verify on-disk freshness on receipt.
- Register the intercom tool deferred when configured (`toolExposure`), with the codemode hint in reply guidance.
- Name the missing send/ask field in the structured `E_INTERCOM_INVALID_PARAMETERS` result and list the fields that arrived.

### Notes
- The community busy-headless refusal commit (#221) stays excluded: its regression was not root-caused, and the fork keeps its own bounded delivery/UNKNOWN behavior instead.
- No provider calls were needed: the full fork test list including the new tool-exposure, Herdr filter, deferred registration and attachment-freshness tests passes locally.

## [0.18.1-fork.12] - 2026-11-23

### Fixed
- Retain local Unix socket and named-pipe sessions during heartbeat starvation while preserving TCP eviction and endpoint probing.
- Route messages to disconnected exact session IDs without falling through to live same-name look-alikes.
- Probe broker endpoints when broker.pid names an unseen process before deciding whether startup is safe.
- Ignore late lifecycle events from disposed/replaced sessions so stale callbacks cannot mutate the current session state.

## [0.18.1-fork.11] - 2026-11-22

### Fixed
- Normalize provider-generated omission tokens and unrelated read-only action fields at the model-call boundary before Schema validation, while keeping routing IDs and side-effecting real extras fail-closed.
- Add model-facing minimal-parameter guidelines and regression coverage for `list-cwd`, nullable optional fields, malformed follow-up controls and sensitive routing IDs.

## [0.18.1-fork.10] - 2026-11-22

### Fixed
- Bind scheduled follow-up due handling to the exact message, peer, owner and Intercom runtime so stale, cancelled or mismatched due events settle as unknown before querying or sending.
- Add provider-free integration coverage for runtime replacement, wrong-peer bindings and cancelled follow-up due events.

## [0.18.1-fork.9] - 2026-11-06

- Expose retained broker replacement/reply relationships through the existing sender-scoped message-status result. Late replies retain their original reference and cannot answer a replacement ask.
- Keep transport correlation separate from execution, business completion and approval; old/missing/unsupported metadata stays unknown. No new event/query or shared-broker restart.

## [0.18.1-fork.6] - 2026-11-03

### Added
- Synchronize community main through `4b387e8001167eb949e6697d089b6cd6117de761`, retaining the fork's bounded delivery, explicit wake, runtime-version and parameter-correction contracts.
- Include community no-wake sends, late-reply demotion, stale broker recovery, extension-channel unregister, and Herdr-free SSH discovery.

### Fixed
- Preserve scoped receipt routing and durable ask replay behavior while integrating the community late-reply path.


### Added
- `toolExposure: "deferred"` in `config.json` keeps the `intercom` tool out of the model's tool list, which saves about 4.2 KB on every request. The tool stays callable from codemode scripts as `tools.intercom({...})`, and reply hints and errors name that call. Incoming messages, `/intercom` and `/handover` work as before. The choice is made once at startup, so the tool list never changes mid-session. The default stays `"direct"`. Thanks to [@jalaxy33](https://github.com/jalaxy33) for #224.
- pi-intercom works under the Herdr desktop app (herdr-app with herdr-core). `openProjectPaneIfMissing` and `/handover` to a project path start Pi in a herdr-core terminal beside the caller and focus it, and `list` shows the space, tab and pane of sessions in Herdr app terminals. The Herdr TUI keeps working as before. Cross-machine discovery still uses the TUI's saved machines. This fixes opening a project pane under the desktop app, which failed with `Unknown option: --version`, and Pi now starts with the caller's PATH, so a Pi installed with mise or nvm is found. Thanks to [@llehouerou](https://github.com/llehouerou) for #204 and [@myohei](https://github.com/myohei) for issue #217.
- Under the Herdr app, `herdr.projectPlacement: "space"` in `config.json` opens a project in its own space instead of a pane beside the caller: a new tab in the space whose first terminal is in that folder now, or a new space named after it. The default stays `"pane"`. Pi in a new space starts with the caller's PATH, as in a pane. Thanks to [@llehouerou](https://github.com/llehouerou) for #205.
- A `file` attachment whose `name` is an absolute path is fingerprinted when sent. If the file changed or was deleted before it reaches a receiver on the same machine, its header says `(changed on disk since it was sent)` or `(no longer on disk)`. Thanks to [@tryingET](https://github.com/tryingET) for #218.
- Sending to `name@machine` no longer requires Herdr. pi-intercom connects to the machine over SSH by that host name (including `~/.ssh/config` aliases), finds the session in that machine's intercom roster, and delivers the message there. This also reaches Pi sessions that run outside a Herdr pane on a machine saved in Herdr. The SSH connection must work without a password or host-key prompt. Thanks to [@mblarsen](https://github.com/mblarsen) for issue #194.
- Extension channels have `unregister()`. A session can leave a namespace it registered, which frees one of its 32 extension slots and, if it owned the namespace, hands ownership to the next owner-eligible member. Thanks to [@wayne930242](https://github.com/wayne930242) for #184.
- A sender can mark a message as information only. With `noWake: true` on `send` (or `pi-intercom send --no-wake`), an idle session gets the message without starting a new turn and reads it the next time it runs, so a "no reply needed" update no longer costs the receiver a full model request. Asks and replies always wake the receiver. Thanks to [@erikdarlingdata](https://github.com/erikdarlingdata) for issue #195.
- `list` can show only the sessions in one Herdr workspace or tab. Pass `workspaceId` or `tabId` with an ID from the list output; sessions outside that location, or not in Herdr, are left out. Thanks to [@odfalik](https://github.com/odfalik) for #212.

### Changed
- Intercom messages in the chat no longer redo their layout on every screen redraw, so long sessions with many messages redraw with less work. Thanks to [@chpock](https://github.com/chpock) for #203.
- Intercom tool rows, confirmations and results show the recipient's session name when you address it by ID or ID prefix. Thanks to [@igt-sferk](https://github.com/igt-sferk) for #210.
- The bundled `pi-intercom` skill is a quarter of its old size and no longer says intercom is same-machine only, which made agents refuse to message sessions on other machines. It now covers sending and handing over to `name@machine`, asking a waiting subagent a follow-up question inside your reply, and steering a subagent after a progress update.
- Intercom errors now say what to do next: a failed `reply` points to `pending` or `send`, an `ask` to another machine says to use `send`, an `ask` to a subagent that is waiting on you says to answer with `reply`, and a message to a folder with no session asks the agent to open a new Pi pane only when you want one.
- Tool rows, confirmations and results show the recipient's session name when you address it by ID or ID prefix. Thanks to [@igt-sferk](https://github.com/igt-sferk) for #210.
- Long sessions with many intercom messages redraw faster, because messages no longer redo their layout on every redraw. Thanks to [@chpock](https://github.com/chpock) for #203.
- The README now explains ask timeouts (10 minutes for the Pi tool, 120 seconds for the CLI, and the broker's own `PI_INTERCOM_ASK_TIMEOUT_MS` limit) and the mailbox for disconnected sessions: who gets queued mail, when it expires, and what a broker restart loses. Thanks to [@mimadiule](https://github.com/mimadiule) for issues #188 and #189.

### Fixed
- Incorporate community fixes for stale broker PID ownership/reuse, cross-machine stdin failure handling, stale-session cleanup, late replies, no-wake sends and Herdr-free SSH discovery while retaining the maintained fork contracts.
- A `send` or `ask` with a missing field used to answer "Missing 'to' or 'cwd', or missing 'message' parameter". The error now names the missing field and lists the fields that arrived. Thanks to [@drye](https://github.com/drye) for #215.
- Long synchronous tools no longer make local sessions disappear after 90 seconds. The broker keeps open Unix sockets and named pipes registered regardless of heartbeat silence, and still removes them on socket close/error. TCP heartbeat eviction and client-side broker probes remain enabled. Thanks to [@odfalik](https://github.com/odfalik) for #211 and #213.
- A cross-machine send no longer crashes Pi when SSH or the remote relay closes its input before the message has finished writing. Failed commands retain their diagnostics, and incomplete writes cannot report success. Thanks to [@Oscar-Williams](https://github.com/Oscar-Williams) for #185.
- After a reboot, the broker could refuse to start for hours when its old pid file pointed at a process the system had since given to another user. It now treats that pid as stale. Thanks to [@mimadiule](https://github.com/mimadiule) for issue #186.
- After a reboot, the broker could also refuse to start when its old pid file pointed at an unrelated program of the same user, and intercom stayed down until the file was deleted by hand. The broker now counts the recorded process as a running broker only if it also answers on the broker's socket or pipe; a running broker is still never replaced. Thanks to [@wayne930242](https://github.com/wayne930242) for #198.
- A second broker no longer deletes a running broker's socket when `broker.pid` names a process it cannot see, such as a broker in another pid namespace that shares the intercom directory. The broker now refuses to start while another broker still holds its socket or pipe, whatever broker.pid says. Thanks to [@rubaiz-fd](https://github.com/rubaiz-fd) for #216.
- A reply sent after its ask had timed out, been cancelled, or already been answered was rejected and its content lost. It now reaches the asker as an ordinary message marked as a late reply. If the asker has disconnected or the broker has restarted, the reply fails and the tool tells the agent to use `send` instead. Thanks to [@mimadiule](https://github.com/mimadiule) for issue #187.
- The message compose box now lets you move the cursor and edit mid-message, and scrolls so long messages stay visible. Thanks to [@nimanzik](https://github.com/nimanzik) for #207.
- Late session events after a session is replaced no longer throw a "ctx is stale" error. Thanks to [@Alfabete-spec](https://github.com/Alfabete-spec) for #214 and [@lemonkiller](https://github.com/lemonkiller) for reporting #209.
- A message sent to the exact ID of a disconnected session could go to a connected session with that name, or whose ID starts with it. It is now handled like any message to the disconnected session: it waits in the mailbox, or reaches a live session with the same name and folder at once, and an ask fails because the session is disconnected instead of reaching the look-alike. Thanks to [@olccamy](https://github.com/olccamy) for #202.
- A cross-machine send from a shell could name the wrong session as its origin when several local sessions shared the sender's name, such as several `pi-intercom` CLI runs using the default name. The origin now keeps the name and leaves the session ID unknown instead of picking one of them. Thanks to [@olccamy](https://github.com/olccamy) for #202.

## [0.18.1-fork.5] - 2026-10-31

### Added
- Add an execution-boundary normalization step so direct tool/codemode calls omit nullable optional fields and empty attachment arrays after action-aware preflight, without changing the requested action or routing IDs.
- Keep runtime-version upgrade advice in the UI-only maintenance path instead of appending it as model context, while retaining raw history for audit/replay.
- Extend `intercom status` with loaded/selected runtime, idle/queue/held-message/pending-ask maintenance facts and an explicit manual safe-idle reload boundary.

### Fixed
- Prevent malformed optional values from reaching the Intercom execution switch after validation and keep display-only runtime advice out of later provider requests.

## [0.18.1-fork.4] - 2026-10-31

### Added
- Add provider-preferred strict JSON Schema sampling for the Intercom tool while retaining nullable optional-field compatibility.
- Add pre-send action/parameter validation with machine-readable `E_INTERCOM_INVALID_PARAMETERS` corrections and `NOT_SENT`/`CORRECT_ARGUMENTS_ONCE` retry semantics.
- Add regression coverage proving placeholder IDs and unsupported fields cannot allocate or send a message, while valid nullable optional arguments remain minimal.

### Fixed
- Explain how to repair `unused`, `:omit` and other placeholder routing values instead of treating them as pending ask IDs.
- Keep unresolved reply targets fail-closed before any broker send and preserve existing `UNKNOWN`/no-replay behavior after message allocation.

## [0.18.1-fork.3] - 2026-10-29

### Added
- Add action-specific Intercom guidance so long-running work uses `send`/`wake: true`, while blocking `ask` is reserved for short decisions.
- Add regression coverage for malformed optional ask controls, post-allocation cancellation, and stale reply-edge fallback.

### Fixed
- Ignore blank `escalateTo` and malformed optional `followUp` controls with explicit `parameterWarnings` while preserving the primary ask.
- Distinguish cancellation before send (`NOT_SENT`) from post-allocation `UNKNOWN` outcomes with retained transport evidence.
- Fall back to one exact-sender ordinary response when a delivered ask's `replyTo` edge is no longer pending, instead of leaving the response unsent.

## [0.18.1-fork.2] - 2026-10-29

### Added
- Add optional `ask.followUp` composition with `pi-schedule-prompt`: exact session/request/message/goal/phase binding, finite delay/expiry and one status-only reminder.
- Cancel only on an exact `replyTo` plus peer-session match, read back the persisted cancellation state and preserve `UNKNOWN` for create/reply/cancel races, disconnects and late replies.
- Keep ACK/PENDING and transport/wake receipts separate from execution and business completion; never replay the original business action.

### Fixed
- Purge or reject stale queued follow-up wakeups at cancellation and re-read the persisted schedule binding immediately before status delivery.

## [0.18.1-fork.1] - 2026-10-28

### Changed
- Integrate community v0.18.1 at `02913edcd7b1bdb21b480852ff82f674d309c651` while retaining the maintained fork's delivery, wake, runtime-version and cross-machine contracts.
- Keep the Pi 1.2+ idle-wake notice behavior from community 0.18.1 without dropping the fork's explicit/legacy wake semantics.

### Added
- Retain broker-backed `message-status-v1` queries, bounded ask waits with explicit `UNKNOWN` evidence, alternate-owner notification and CLI status queries from fork.4.

### Fixed
- Retain cross-machine stdin failure handling from fork.4: early stdin closure remains diagnostic, timeouts reap the child, and incomplete input cannot report success.

## [0.18.0-fork.4] - 2026-10-27

### Added
- Add broker-backed `message-status-v1` queries that expose retained receiver receipts and reply state without inferring execution or business completion.
- Bound ask waits with per-request `timeoutMs`; return explicit `UNKNOWN` evidence and optionally notify one alternate owner without replaying the original business action.
- Add CLI status queries and document the delivery/receipt/execution boundary.

### Fixed
- Cross-machine sends handle early stdin closure without an unhandled EPIPE/EOF error. Failed commands retain their diagnostics, timeouts still reap the child, and incomplete input cannot report success. Adapted from [@Oscar-Williams](https://github.com/Oscar-Williams)' [upstream PR #185](https://github.com/nicobailon/pi-intercom/pull/185); no automatic send retry is added.

## [0.18.0-fork.3] - 2026-10-22

### Changed
- On Pi 1.2.0 or newer, a message that wakes an idle session no longer adds an extra "New intercom message above." line to the transcript. Older Pi versions still show that line, because they need it so other extensions can add to the prompt. Thanks to [@odfalik](https://github.com/odfalik) for #182.

- Retain strict stable/fork host recognition, shared idle-wake reservation, ordinary notice silence, actionable relays and runtime-version advisories.

## [0.18.0-fork.2] - 2026-10-21

- Report loaded extension/broker versions, preserve optional version metadata across legacy brokers and provide bounded safe-idle upgrade advice without changing authored messages, wake policy or process state.

## [0.18.0-fork.1] - 2026-10-21

- Integrate community 0.18.0 at 684784ce, retaining exact reply routing, explicit/legacy wake semantics, native custom turns and actionable result relays. Preserve queued receipts and per-message expansion together.

## [0.18.0] - 2026-10-20

### Highlights
- In fullscreen mode, click a message to expand or collapse just that one.
- Sending to a session that isn't connected now says the message is waiting for it, instead of `Message sent`.
- Queued messages are no longer lost a few seconds after the last session closes.
- A shortened or slightly wrong session name now reaches the right session, or tells you which name you probably meant.
- `handover` works when your selected model is a virtual model, such as a router.

### Added
- In fullscreen mode, clicking an intercom message expands or collapses just that message. Ctrl+O still expands or collapses all of them at once. Thanks to [@summer-tt](https://github.com/summer-tt) for #178.

### Fixed
- `handover` failed with `Virtual model … must be routed before streaming` when the selected model was a Pi virtual model, such as a router. It now works with virtual models. Thanks to [@colinperel](https://github.com/colinperel) for #176 and #177.
- A `send`, `reply`, or progress update to a disconnected session said `Message sent`, even though the message was only waiting in the broker's mailbox for that session to come back. The result now says the session is not connected and the message is waiting until it reconnects. A message that arrived after its session was replaced or shut down used to vanish without a trace; the sender now gets an `expired` receipt for it. Thanks to [@Jaggerxtrm](https://github.com/Jaggerxtrm) for #172.
- A slightly wrong session name failed with `Session not found`, which reads as if the session had died. This happened most often with Herdr subagent names like `subagent-chat-…` that were cut short. A name that isn't an exact match now goes to the one connected session whose name starts with it, and the result says which session that was. A message to the exact name of an offline session still waits in that session's mailbox and never goes to a different session. If several names match, the error lists them; if none do, it suggests the closest name and points to `intercom list`. `status` now shows the session's own name. Thanks to [@cabi](https://github.com/cabi) for #174 and #175.
- Messages queued for a disconnected session were lost about 5 seconds after the last connected session closed, because the broker shut down when idle and its mailbox lives in memory. The broker now stays running while it holds queued messages, and shuts down once they have been delivered or have expired (after 24 hours). Thanks to [@odfalik](https://github.com/odfalik) for raising this in #173.

## [0.17.1-fork.7] - 2026-10-20

- Preserve explicit wake intent when existing result/decision relays target another session; modern relay results no longer silently become context-only notices.
- Route local relays through the same receiver policy instead of bypassing `inboundTrigger: "never"`. Ordinary notifications remain quiet; no broker, core or subagent executor changes.
- Add provider-free red/green regressions and an optional installed-Pi native-turn smoke covering starting/settling, both busy-delivery policies, duplicate suppression and retained broker compatibility.

## [0.17.1-fork.6] - 2026-10-20

- Display existing attention intent and transport receipts without inventing task start or completion; preserve exact reply binding and wake semantics.

## [0.17.1-fork.5] - 2026-10-19

- Reuse the same sender-matching predicate for in-memory and recovered durable asks, including explicit short-ID cross-checks bound by exact `replyTo`.
- Report sender mismatches accurately after recovery, and strengthen the duplicate-name negative regression with a third-party destination.
- Preserve the exact message ID, recipient scope and full sender ID as the routing authority; no broker or existing-session restart is required for disk installation.

## [0.17.1-fork.4] - 2026-10-19

- Include exact sender IDs in ordinary inbound reply hints; duplicate display names no longer force an unnecessary roster lookup.
- Route sends with an explicit pending `replyTo` through that message's sender binding before resolving duplicate names. Unbound ambiguous destinations are never guessed.
- Show full session IDs in duplicate-name compose labels instead of collision-prone eight-character prefixes.
- Preserve context-only/wake semantics, scope isolation, broker lifecycle and existing-session activation boundaries.

## [0.17.1-fork.3] - 2026-10-18

- Restore implicit task wake for pre-protocol senders; new clients stamp each message with `wakeProtocol: 1`, keeping modern ordinary status messages quiet.
- Preserve explicit `wake: false`, receiver `never`/`always` policies, ask/reply/handover routing and duplicate suppression. No text heuristics or fabricated pending asks.
- Report context-only intent versus wake requests separately from transport delivery; update task examples and document mixed-version activation limits.

## [0.17.1-fork.2] - 2026-10-18

- Default ordinary peer status to context-only; explicit asks/replies, handovers and `wake: true` still request attention.
- Preserve source with native custom turns on Pi 1.3+ and retain legacy/explicit policy and human-priority behavior.
- Carry explicit wake semantics across relay envelope v2; old relay peers fail closed instead of silently dropping task attention.

## [0.17.1-fork.1] - 2026-10-17

- Integrate community v0.17.1 Windows persistence, bounded stalled-peer queues and ask-preferred bare replies.
- Retain durable routing, pending-ask protection, dedupe, human-first delivery and restart-stable addressing.

## [0.17.1] - 2026-10-14

### Highlights
- Extension state now saves on Windows. Before, every save failed quietly.
- A plain `reply` answers the ask you are working on, not an older message that came in without starting a turn.
- One stuck session can no longer make the broker's memory grow without limit.

### Fixed
- On Windows, extension state was never saved. Every save failed with `Failed to persist extension state`, because Windows won't flush a file that was opened read-only. The broker now opens the file for writing first. If a save still fails, the message now includes the underlying error. Thanks to [@coylemichael](https://github.com/coylemichael) for issue #166.
- A plain `intercom({ action: "reply" })` could answer the wrong session. A message that didn't start a turn stayed queued. That covers every message under `inboundTrigger: "never"` and non-replies under `"replies"`. The next turn then replied to that message's sender instead of the ask the turn was about, and the asker waited until its ask timed out. A plain reply now answers the one ask that arrived since the last turn. If several asks arrived at once, it asks you to name the session with `to`. Thanks to [@peterdsharpe](https://github.com/peterdsharpe) for issue #167.
- The broker kept every message for a session that had stopped reading from its connection, so one stuck session could grow the broker's memory without limit. One report reached 6 GB over a month. The broker now drops a connection once more than 8 MB is waiting for it, and later messages for that session wait in its mailbox, as with any other disconnect. Waiting messages also no longer use far more memory than their size. A session that reconnects to a large backlog still gets all of it. Thanks to [@luwanglin](https://github.com/luwanglin) for issue #168.

## [0.17.0-fork.1] - 2026-10-11

- Integrate community 0.17.0 pool isolation, receiver-confirmed delivery, liveness cleanup and persistent reconnect.
- Retain durable ask/reply, scoped routing, dedupe, human-first delivery and restart-stable routing.
- Replayed durable asks without a surviving receipt report unknown, never a false delivered result.

## [0.17.0] - 2026-10-10

### Highlights
- Move a running session into its own intercom pool with `/intercom-pool <name>`, so it only talks to sessions in that pool.
- A send now reports success only after the other session confirms it got the message. Messages to a session that crashed are no longer reported as delivered.
- Sessions that crash or stop responding drop off the session list on their own, and messages to them wait until they reconnect.
- After the broker goes away, sessions keep trying to reconnect until it comes back, instead of staying offline.
- If you use a shared `stableId` in `config.json`, switch to a separate `PI_INTERCOM_STABLE_ID` per session, then close all Pi sessions once after upgrading.

### Added
- `/intercom-pool <name>` moves a running session into a separate intercom pool, so it only talks to sessions in that pool. `/intercom-pool default` moves it back. The current pool shows in `status` and in the `/intercom` overlay. Thanks to [@Pl8tinium](https://github.com/Pl8tinium) for issue #156.

### Fixed
- If a background reconnect to the broker failed, pi-intercom never tried again. The session stayed offline until you next used the `intercom` tool or overlay. It now keeps retrying, waiting 1s, 2s, 5s, 10s, and then 30s between tries, until the broker is reachable (#159).
- A send could report `socket_delivered` for a message the other session never got, because that session's process had died while its connection still looked open. The broker now waits up to 5 seconds for the receiving Pi session to confirm the message. Without that confirmation, the send reports an unconfirmed outcome you can retry, and an `ask` to an unresponsive session fails right away instead of waiting for the ask timeout. If the session was only slow, its later reply still arrives as an ordinary message. A send that reaches a session while it reloads can also report unconfirmed. The CLI and other non-Pi clients work as before. Thanks to [@catlain](https://github.com/catlain) for issue #157.
- Two running Pi sessions with the same intercom session ID no longer take the ID from each other every second, with messages going to whichever one registered last. The first running session keeps the ID. The second gets `E_SESSION_HELD`, stops reconnecting, and shows which process and directory hold the ID; `/reload` tries again. If the session holding an ID has exited, a new session can take it right away. **Behavior change:** a machine-wide `stableId` in `config.json` now lets only one session at a time use intercom, so set a separate `PI_INTERCOM_STABLE_ID` for each session instead. This takes effect once the broker restarts, so close all Pi sessions once after upgrading. Thanks to [@Ribelio](https://github.com/Ribelio) for #155.
- A session whose process died without closing its connection stayed in the session list, and messages kept going to it. The broker now drops a session that has been silent for three heartbeat intervals (90 seconds by default). Messages to it wait and are delivered when it reconnects. Thanks to [@catlain](https://github.com/catlain) for issue #157.
- When an intercom message and a subagent notice reached an idle session at the same time, both extensions tried to wake it, and the second wake failed with `Agent is already processing a prompt`. pi-intercom and pi-subagents now share one wake per session, so the second message is added to the turn the first one starts. This needs the matching pi-subagents release.

## [0.16.1-fork.1] - 2026-10-06

- Merge community 0.16.1 idle wakeup and expanded outgoing-message fixes without dropping our durable ask/reply, message receipts, human-first, cancellation, dedupe, or restart-stable routing.
- Standardize maintained `main`, pure community `upstream-main`, fork version tags and GitHub release assets.
- Include English/Chinese README and release verification instructions in the package.

## [0.16.1] - 2026-10-04

### Highlights
- An intercom message that wakes an idle session now starts a normal turn, with everything your other extensions add to the prompt. Providers such as pi-claude-bridge no longer fail on that turn or get stuck afterwards.
- You can see when a message woke a session: the transcript shows a short "New intercom message above." line.
- Press Ctrl+O to read the full text of messages you send, not just the first line or so.

### Fixed
- A message that arrived while a session was idle started a turn without other extensions' `before_agent_start` additions to the prompt. Providers that check the prompt, such as pi-claude-bridge, failed that turn, and the session could stay broken afterwards. The message is now added to the session first, and the session wakes through a normal prompt, so those additions are included. The transcript shows the wake as a short "New intercom message above." line. Sessions already broken by the old behavior need the manual fix described in issue #152. Thanks to [@BGamboa13](https://github.com/BGamboa13) for issue #152 and [@pmontiel-x](https://github.com/pmontiel-x) for the follow-up diagnosis.
- Pressing Ctrl+O now shows the full message of an outgoing `intercom` or `contact_supervisor` call. Before, long messages stayed cut off at a short preview even when expanded. Thanks to [@summer-tt](https://github.com/summer-tt) for PR #153.

## [0.16.0] - 2026-09-30

### Highlights
- Hand your work to another session with `/handover`. Pi writes up what this session learned, decided, and changed, and the other session picks up the next task without starting from scratch.
- Hand over to Pi sessions on your other computers. The `/handover` picker lists sessions on this machine and, when you ask, on your saved Herdr machines.
- Press `h` in the Alt+M session list to hand over to the highlighted session.
- On Windows, the broker no longer starts through a VBScript file that security tools flagged, and opening a Herdr project pane now starts Pi.

### Added
- `/handover <target> [next task]` and the intercom tool's `handover` action hand your session's context to another session. Pi summarizes what the session learned, decided, and changed, and the receiving session starts on the next task. You can edit the summary before sending it. If you give a project path and no session is running there, a Herdr pane opens one. `name@machine` targets on saved Herdr machines work too.
- `/handover` with no arguments opens a picker. Choose a session on this machine, start a new session in a project, or load Pi sessions from your other Herdr machines. In the Alt+M session list, press `h` to hand over to the highlighted session.

### Changed
- On Windows, the broker no longer starts through a `broker-launch.vbs` file, which endpoint security tools flagged as suspicious. It now runs as one hidden Node process, the same way as on other platforms, and a failed start shows the broker's error output. If you set a custom `brokerCommand` on Windows, it must point to an executable, not a `.cmd` shim. Thanks to [@jhonruda25](https://github.com/jhonruda25) for issue #142.

### Fixed
- You can now send to Pi sessions on another machine even if they were never renamed in Herdr. Address them as `full-session-uuid@machine`. Before, only renamed sessions could be found.
- Opening a Herdr project pane now starts Pi on Windows. The command was sent in quotes, and PowerShell printed it as text instead of running it. Thanks to [@elliot-chung](https://github.com/elliot-chung) for #143.
- When another machine can't be reached, the error now shows Herdr's reason instead of raw debug output. If that machine's Herdr server is too old to list sessions, the error says how to update it.

## [0.15.0] - 2026-09-27

### Highlights
- Send one-way text messages to Pi sessions on saved Herdr machines with `name@machine` addressing.
- Keep remote brokers local-only while SSH carries messages between machines.
- See a clear `unverified cross-machine` label on messages received from another machine.
- Update pi-intercom on Windows without open Pi sessions locking the installed package.

### Added
- Added one-way text `send` to `name@machine` or `full-session-uuid@machine` over SSH through enabled Herdr saved machines. Remote brokers remain local-only, received messages are clearly marked as unverified, and unsupported operations fail with a clear error. Thanks to [@odfalik](https://github.com/odfalik) for issue #138 and the original prototype.

### Fixed
- Open Pi sessions no longer prevent package updates on Windows. Thanks to [@XWIlluDelu](https://github.com/XWIlluDelu) for #139.

## [0.14.0] - 2026-09-23

### Highlights
- Coordinate with other sessions from scripts or over SSH using the new command-line client.
- Keep messages from interrupting your input with optional human-first delivery.
- Find sessions more easily with Herdr locations and a shorter session list.
- Messages arriving during compaction now reach their destination afterward.

### Added
- Added a command-line client with `list`, `send`, and `ask` commands for scripts and coordination over SSH. Thanks to [@pinion05](https://github.com/pinion05) for #131 and issue #130.
- Added opt-in `busyDelivery: "human-first"` to hold peer messages while you're typing and deliver them at turn boundaries. The default behavior is unchanged. Thanks to [@SiebertLanhove](https://github.com/SiebertLanhove) for #128.
- Extensions can use the `intercom:session-identity` event to give a session a fixed ID without changing its readable name. Thanks to [@Q-xuan](https://github.com/Q-xuan) for raising the readable child name problem in nicobailon/pi-subagents#2432.
- `list` now shows the workspace, tab, and pane for sessions hosted in Herdr. Thanks to [@odfalik](https://github.com/odfalik) for #129.

### Changed
- `list` and `list-cwd` show a one-line summary in the TUI; expand it to see every session. The model still sees the full list. Thanks to [@SiebertLanhove](https://github.com/SiebertLanhove) for #127.

### Fixed
- Messages held for delivery now report when they're queued or dropped, including after cancellation, supersession, a reply, or session shutdown.
- Messages arriving during compaction are delivered afterward instead of being lost. Thanks to [@alexjc](https://github.com/alexjc) for #133.

## [0.13.0] - 2026-09-02

### Highlights
- You can now give the current session a friendly alias from pi-intercom.
- Aliases show up right away in the session list, messages, replies, overlays, and incoming-message displays.
- Windows broker startup is more reliable with non-ASCII profile paths and stricter Windows Script Host setups.

### Added
- Added `/alias <name>` plus the interactive `/alias` and `/alias menu` forms for naming the current session. Thanks to [@yceachan](https://github.com/yceachan) for issue #122.

### Fixed
- Fixed hidden Windows broker startup when the user profile path contains non-ASCII characters or Windows Script Host cannot infer the VBScript engine. Thanks to [@maelo1028](https://github.com/maelo1028) for issue #121 and [@Agustin-Prieto](https://github.com/Agustin-Prieto) for issue #123.

## [0.12.1] - 2026-08-29

### Highlights
- Replies to inbound asks are now harder to send to the wrong local session by mistake.
- The `intercom` tool now stays in the active tool set, which avoids a late-session prompt-cache reset when intercom first becomes useful.
- Existing configs that still mention `toolVisibility` keep loading; the old setting is simply ignored.

### Fixed
- Refuse non-reply `send` calls to a different target during a turn triggered by an inbound ask, preventing CWD hierarchy or roster guesses from misdirecting replies. Thanks to [@yceachan](https://github.com/yceachan) for issue #117.

### Removed
- Removed `toolVisibility` and the `after-first-use` reveal path. The generic `intercom` schema and prompt snippet now stay stable for provider prompt caches, and existing `toolVisibility` config keys are ignored. Thanks to [@XWIlluDelu](https://github.com/XWIlluDelu) for issue #118.

## [0.12.0] - 2026-08-22

### Highlights
- Extensions can now ask pi-intercom to send a message through the current session without losing user consent, sender attribution, or delivery feedback.
- Teams can isolate intercom traffic with `PI_INTERCOM_SCOPE_ID`, so unrelated sessions do not see or receive each other's scoped messages.
- The generic `intercom` tool can stay hidden until it is first useful, keeping quiet sessions less cluttered.

### Added
- Added a consent-aware extension outbox API with `intercom:outbox-request` and `intercom:outbox-result` events for notify-only same-process extension sends. Outbox sends honor `confirmSend`, always return a terminal result for valid request IDs, use scoped target resolution, and leave attributed sender-side transcript traces. Thanks to [@elecnix](https://github.com/elecnix) for #110.
- Added opt-in broker-enforced routing scopes through `PI_INTERCOM_SCOPE_ID`. Scoped sessions only see, route, recover mailbox messages, receive presence events, and use extension-bus owner, publish, and state traffic with sessions in the exact same opaque scope. Unscoped sessions keep existing behavior. Thanks to [@YeungKC](https://github.com/YeungKC) for issue #112.
- Added opt-in `after-first-use` visibility for the generic `intercom` tool, keeping its model schema and prompt out of unused sessions until an inbound message, overlay send, or bundled skill load reveals it. Broker reception and the child-only `contact_supervisor` tool remain available while it is hidden. Thanks to [@XWIlluDelu](https://github.com/XWIlluDelu) for PR #111.

## [0.11.0] - 2026-08-19

### Highlights
- Messages can no longer land on a stale peer: if the target session restarted or was replaced, the send fails clearly or retries against the live session instead of silently reaching the wrong endpoint.
- Retrying a send with the same message ID is now safe. Identical retries never deliver twice, and reusing an ID with different content is rejected.
- Send results now include structured delivery details (state, error code, whether a retry is safe), so failures are actionable instead of guesswork.
- The session list now shows each peer's tmux pane ID, making it easier to find and drive the right terminal.
- Delivered blocking asks leave a local pending-ask record, so you can see what a peer is still waiting on.

### Added
- Endpoint-bound direct delivery: sends target the exact live session and safely retry once when the target reconnects mid-send, with bounded replay protection for repeated message IDs. Thanks to [@xiangbianpangde](https://github.com/xiangbianpangde) for #106.
- Local pending-ask records for delivered blocking asks. Thanks to [@bcanvural](https://github.com/bcanvural) for issue #104.
- tmux pane IDs in the session roster. Thanks to [@odfalik](https://github.com/odfalik) for issue #102 and PR #101.

### Changed
- Reusing a message ID with different content now fails with a clear error instead of relying on receiver-side duplicate suppression.
- Clarified that agents should re-list stale intercom session IDs and skip self-targets.

## [0.10.1] - 2026-08-12

### Fixed
- Resolve the default broker `tsx` launcher from flat plugin-store installs when package resolution fails, and include broker stderr when startup exits early. Thanks to Eduardo Marquez (`DocksDocks`) for issue #97.
- Preserve attachments when replying through `intercom({ action: "reply" })`. Thanks to Ruoshan Huang (`ruoshan`) for issue #99.

## [0.10.0] - 2026-08-09

### Added
- Added cwd-scoped `send` and `ask` targeting plus `openProjectPaneIfMissing` for visible cross-codebase peer conversations through Herdr project panes.

### Changed
- Cleaned intercom tool copy, visible-peer skill guidance, and broker protocol validation structure.

### Fixed
- Surface malformed intercom config errors with path context instead of silently falling back to defaults.
- Fail blocking `ask` and supervisor-decision requests immediately when the target is not connected instead of accepting a mailbox delivery that can wait until timeout.
- Prevent disconnected mailbox routing from delivering a message back to its sender or transferring mail through runtime-only unnamed-session aliases. Thanks to ELA718 for PR #93.
- Extend unnamed-session fallback aliases with enough session-ID characters to distinguish UUIDv7 sessions started close together.

## [0.9.3] - 2026-08-08

### Fixed
- Allow replies to target pending asks by a unique sender session-ID prefix. Thanks to Benjamin Jesuiter (`bjesuiter`) for PR #85.
- Detect half-open broker sockets and reconnect clients. Thanks to Nicolas Marchildon (`elecnix`) for issue #89 and PR #88.
- Hand busy interactive inbound messages directly to Pi's safe steering queue instead of waiting for aggregate idle, preventing stale coordination from appearing hours after it was received. Thanks to Xiangzhe (`xz-dev`) for issue #86 and PR #87.
- Treat a public send to the sole pending asker as its reply. Thanks to Grant Hutchins (`nertzy`) for PR #90.
- Display session-ID prefixes that distinguish listed sessions. Thanks to Chris Goddard (`chrisgoddard`) for issue #83.

## [0.9.2] - 2026-08-03

### Fixed
- Avoid relaunching standalone Pi executables as the Node runtime when starting the default broker process. Thanks to ZacharyQin for PR #82 and to jeffutter and awaae001 for confirming the impact.

## [0.9.1] - 2026-07-30

### Fixed
- Scoped name-based queued-mail redelivery to sessions that also match the target's directory. A disconnected session's queued messages, including replies addressed to its exact session ID, could previously be delivered to an unrelated same-named session in a different project folder. Directories compare through the same normalization used by `list-cwd`, so a relaunch reporting the same directory via a trailing slash or symlink still receives its mail.

### Changed
- Rewrote the broker frame reader as a bounded state machine and made frame writes a single allocation, removing quadratic `Buffer.concat` accumulation on fragmented socket reads (up to ~28x faster on heavily fragmented frames).
- Cached the collapsed preview and width-keyed wrapped body lines in the inline message renderer, cutting repeated rerender cost of long messages by ~2-3x while keeping live theme changes applied per render.

## [0.9.0] - 2026-07-29

### Added
- Added a bounded in-memory broker mailbox so replies to recently disconnected named CLI senders are queued and delivered when a process reconnects with the same name. Thanks to Luke (`valkyriweb`) for issue #63.
- Added protocol-visible delivery metadata, receiver lifecycle receipts, receiver-side inbound message dedupe, explicit cancel/supersede controls, and clearer ask-timeout receipts for ordered delivery diagnostics. Thanks to Donnie Thomas (`donnielrt`) for issue #65.

## [0.8.0] - 2026-07-29

### Added
- Added opt-in restart-stable intercom session IDs via `PI_INTERCOM_STABLE_ID` or `stableId` in `config.json`. Thanks to iRonin for issue #39.
- Added `/intercom-id` to insert a stable handoff snippet for the current session into the editor. Thanks to dataforxyz for PR #60.
- Added `intercom({ action: "list-cwd" })` to list peers scoped to the same working directory. Thanks to iRonin for PR #58.
- Added live context-window usage to session presence and list output. Thanks to iRonin for PR #59.
- Added a silent namespaced extension bus for non-conversational extension coordination. Thanks to Kieran Bond for PR #69.

## [0.7.0] - 2026-07-29

### Changed
- Documented `PI_INTERCOM_ASK_TIMEOUT_MS` for configurable ask/supervisor timeouts. Thanks to wiansapu for issue #14.
- Clarified session addressing copy so the short IDs shown by `list` are documented as usable prefixes. Thanks to Grant Hutchins for PR #66.
- Updated Pi runtime peer metadata and tool schemas for the `@earendil-works` package scope and Pi-bundled `typebox`/`pi-ai` packages.
- Centralized pi-intercom runtime and config paths under `PI_CODING_AGENT_DIR` when set, defaulting to `~/.pi/agent`.
- Hardened default broker auto-spawn to launch the resolved bundled `tsx` CLI through the current Node executable instead of resolving `npx` through `PATH`; custom `brokerCommand`/`brokerArgs` remain available as advanced trusted config.
- Added an `inboundTrigger` policy (`always`, `replies`, or `never`) so users can reduce inbound auto-trigger risk while preserving existing behavior by default.
- Made inline intercom messages collapse and expand with Pi's `Ctrl+O` custom-message toggle while keeping sender, preview, reply, and attachment cues visible. Thanks to RyanKim17920 for PR #32.
- Improved inline message theme hierarchy with separate semantic styling for borders, headers, body text, and metadata. Thanks to Sreenath for PR #68.

### Fixed
- Added broker-owned local trust metadata, clearer stable-ID trust boundaries for duplicate names, per-connection rate limiting, and no-op presence coalescing for local IPC abuse hardening.
- Added an inbound broker frame size cap to reject oversized local IPC messages before buffering their payloads.
- Restricted Unix intercom runtime directory, socket, PID, and spawn-lock permissions.
- Rechecked single-flight ask state after session target resolution so concurrent regular asks fail safely instead of crashing on an unhandled rejected reply waiter.
- Refused broker-level mutual asks that would deadlock two sessions, and cleared outstanding ask edges when asks are replied to, cancelled, or disconnected.
- Stabilized intercom session addressing across reconnects, idle `/name` changes, replaced Pi sessions, supervisor routing, pending replies, and short-ID targeting.
- Aligned intercom overlay widths with their rendered modal boxes. Thanks to Cat for PR #43.
- Marked failed `intercom` and `contact_supervisor` tool results through Pi's `tool_result` error flag path while preserving structured renderer details.
- Limited the intercom overlay to TUI mode and unsubscribed subagent relay event handlers during session shutdown.
- Added an opt-in Windows localhost TCP transport using a dynamic port, broker protocol health checks, and a local endpoint secret instead of a fixed-port default.
- Stabilized reply/supervisor routing by respecting explicit reply targets, suppressing legacy supervisor tools when native supervisor channels are present, and clearing replied idle-queued asks. Thanks to ThanhNT29Jacky for PR #64.

## [0.6.0] - 2026-05-03

### Added
- Added `brokerCommand` and `brokerArgs` config options for choosing the broker runtime command. Thanks to William Fligor for PR #12.

## [0.5.0] - 2026-05-03

### Changed
- Busy interactive sessions now queue inbound intercom messages until the receiver is idle instead of aborting the active turn.
- Sessions now publish automatic lifecycle status (`idle`, `thinking`, or `tool:<name>`) through intercom presence updates.
- Deferred startup connection, delayed inbound flushes, overlay work, reconnect attempts, and relay callbacks now guard against stale session contexts after shutdown or reload.
- `intercom` and `contact_supervisor` tool calls/results now use compact custom transcript renderers.

## [0.4.1] - 2026-05-02

### Added
- Added `contact_supervisor` `reason: "interview_request"` for child subagents to send structured supervisor interviews, wait for a reply, and receive parsed JSON replies in tool result details when available.

### Fixed
- Busy non-interactive sessions now auto-reply to top-level intercom messages instead of aborting and losing the message.

## [0.4.0] - 2026-05-02

### Added
- Added a `contact_supervisor` tool for `pi-subagents` child sessions so delegated agents can request supervisor decisions or send meaningful progress updates with run metadata.
- Documented subagent-to-supervisor escalation in the README and bundled `pi-intercom` skill.

### Fixed
- Made inline intercom message cards use the available terminal width instead of a narrow fixed width.
- Cleared supervisor ask waiters correctly after cancellation or delivery failure so subagents can ask again.

### Changed
- Stopped tracking `package-lock.json` and ignored local `progress.md` memory files.

## [0.3.0] - 2026-04-27

### Added
- Added `pi-subagents` grouped result relay support over `pi-intercom`, including delivery acknowledgments so parent runs can return compact receipts only after the orchestrator receives the result message.

## [0.2.1] - 2026-04-26

### Fixed
- Delivered `pi-subagents` needs-attention control events to the orchestrator over intercom.

## [0.2.0] - 2026-04-22

### Added
- Added receiver-side `reply` ergonomics for inbound asks. Agents can now use `intercom({ action: "reply", message })` in the triggered turn or later against a single pending ask, plus `intercom({ action: "pending" })` to inspect unresolved inbound asks.

### Fixed
- Migrated extension tool schemas from `@sinclair/typebox` to `typebox` 1.x so packaged installs follow Pi's current extension runtime contract.
- Included `reply-tracker.ts` in the published package so installed extensions can load the new reply-tracking helper at runtime.
- Updated the integration test harness to set `USERPROFILE` alongside `HOME`, keeping temp-home isolation reliable on Windows.

### Changed
- Moved TypeBox from `peerDependencies` to a real `dependencies` entry so `pi install` production installs keep the schema package available at runtime.
- Incoming ask reply hints now prefer `intercom({ action: "reply", ... })` instead of exposing raw `to` and `replyTo` identifiers.
- Updated the bundled `pi-intercom` skill and README examples to prefer `reply`/`pending` over manual reply threading.

## [0.1.11] - 2026-04-20

### Added
- Bundled `pi-intercom` skill with coordination patterns, error handling, constraints, and optional cmux/tmux peer-session spawning for visible multi-session workflows.
- `pi.skills` manifest in `package.json` so `pi install` loads the skill automatically.
- AGENTS.md snippet in README recommending a project-level coordination hint for agents.
- Attachments example to Quick Start section in README.

### Changed
- Incoming message reply hints now say "To reply, use the intercom tool:" instead of "— reply:" so agents are more likely to use the intercom tool instead of replying inline.
- `ask` action now documents the one-at-a-time constraint in the Tool Reference.
- `status` action now clarifies that the session count includes the current session.
- Broker startup no longer uses a non-null assertion for sender session lookup in the `send` handler — missing sessions now produce a `delivery_failed` response instead of a crash.
- Broker spawn lock error handling tightened to check `instanceof Error` before accessing `.code`.
- Broker PID parsing now guards against `NaN` from corrupt PID files.
- `isConnected()` readability cleanup in `IntercomClient`.
- README file structure updated to include `broker/paths.ts`, test files, and `skills/` directory.
- README runtime files section now clarifies that `broker.sock` is macOS/Linux only; Windows uses a named pipe.
- README mermaid diagram changed "Unix Socket" to "Local Socket/Pipe" for cross-platform accuracy.
- README broker limitation rephrased from "must be running" to "auto-spawns on first use and exits when idle."
- README Install section now mentions that the bundled skill is registered on startup.

## [0.1.10] - 2026-04-17

### Fixed
- Broker startup now works on Windows by launching the local `tsx` CLI through a hidden `wscript.exe` helper without treating the helper's expected early exit as a broker failure.

### Changed
- The broker now uses a Windows named pipe instead of a Unix socket on Windows, while keeping the existing Unix socket transport on macOS and Linux.

## [0.1.9] - 2026-04-17

### Fixed
- Declared the extension entry in `package.json` via `pi.extensions` so `pi install npm:pi-intercom` can discover and load the extension from the npm package.

### Changed
- Added `pi-package` package metadata plus peer dependency declarations for every Pi runtime package the extension imports, including `@mariozechner/pi-tui`.

## [0.1.8] - 2026-04-14

### Changed
- Intercom sessions now reconnect automatically after broker disconnects or sleep/wake interruptions instead of staying offline until reload or restart.
- Replaced raw runtime `console.error` intercom disconnect logging with silent recovery so transient broker churn no longer splashes stray text into the Pi TUI.

## [0.1.7] - 2026-04-13

### Changed
- Unnamed sessions now register a runtime-only `subagent-chat-<id>` intercom alias instead of persisting a generic session title into Pi session history, so `pi --resume` can keep showing transcript snippets while unnamed sessions remain reachable over intercom.
- Intercom presence updates now refresh the advertised session name during later turn/intercom activity, so renaming a session does not leave subagents and peers targeting a stale startup alias.

## [0.1.6] - 2026-04-13

### Changed
- Busy incoming intercom messages now try a graceful detach handshake with `pi-subagents` before falling back to interrupting the active turn.
- Reply follow-ups are deferred and re-delivered as follow-up wakeups so final confirmation messages stop causing unnecessary `Operation aborted` interruptions.
- Unnamed sessions now auto-register a stable `session-<id>` display name so orchestrators and delegated children can target each other reliably without a manual `/name`.

## [0.1.5] - 2026-04-13

### Changed
- Switched intercom send confirmation to opt-in. `send` now delivers immediately by default, and interactive confirmation only appears when `confirmSend: true` is set in `~/.pi/agent/intercom/config.json`.
- Replaced the old inverted `autoSend` config with `confirmSend` to make the behavior easier to understand.

## [0.1.4] - 2026-04-13

### Added
- Added an MIT `LICENSE` file and set `package.json` `license` to `MIT`.

### Changed
- Updated `README.md` to mention the `pi-subagents` integration and link to https://github.com/nicobailon/pi-subagents.

## [0.1.3] - 2026-04-10

### Changed
- **Clearer self vs peer identity** — `intercom({ action: "list" })` now shows `Current session` and `Other sessions`, includes short session IDs, and marks same-folder peers with `[same cwd]` so agents are less likely to mistake another session in the same repo for themselves.
- **Picker self anchor** — The session picker now shows the current session as a disabled `[self]` row at the top while keeping only peer sessions selectable.

## [0.1.2] - 2026-04-04

### Changed
- **Reply flows skip approval** — `send` calls that include `replyTo` now bypass the confirmation dialog so reply-hint conversations can continue without an extra approval step.
- **Overlay readability** — The session picker now shows session name/model on the first line and the cwd on a second line with middle truncation, making long paths much easier to distinguish.
- **Documentation clarity** — The README now explains which sessions appear in the picker, how sessions become intercom-connected, and the difference between user-facing `/intercom` usage and agent tool calls.

### Fixed
- **Compose overlay crash** — Replaced the invalid `tui.scheduleRender()` calls with `tui.requestRender()`, fixing the compose overlay crash while typing or sending.
- **Overlay panel chrome** — Restored bordered modal rendering for the session picker and compose overlay so they display as proper overlays instead of floating unboxed content.

## [0.1.1] - 2026-04-04

### Changed
- Added a `promptSnippet` for the `intercom` tool so Pi 0.59+ includes it in the default tool prompt section and improves session-to-session coordination discoverability.

### Changed
- **Pi compatibility refresh** — Updated the extension to match current Pi lifecycle and custom UI APIs, including `session_start` / `session_shutdown` and injected `ctx.ui.custom()` keybindings.
- **Overlay keybindings** — The session picker and compose overlay now use injected, namespaced Pi keybindings instead of reading editor-global bindings directly.
- **Session list correlation** — `list` / `sessions` now carry a `requestId`, so a delayed broker reply cannot be mistaken for a newer session-list request.
- **Reply sends skip approval** — `send` calls that include `replyTo` now bypass the confirmation dialog so reply-hint flows work without an extra approval step.
- **Documentation accuracy** — The README now matches the current implementation, including request correlation, persistence behavior, broker disconnect behavior, and the file layout.

### Fixed
- **Protocol state handling** — Broker and client now reject malformed, unknown, duplicate, and out-of-order protocol messages instead of silently accepting them.
- **Duplicate-name routing** — Sends to a duplicated session name now fail with an explicit error instead of routing to the first match.
- **Delivery failure visibility** — `delivery_failed.reason` now flows through the client, tool results, and compose overlay error UI.
- **Disconnect and startup errors** — Broker spawn failures, early broker exits, protocol failures, and disconnects now preserve the real error instead of collapsing to generic messages.
- **Disconnect-time writes** — Client operations now fail cleanly during disconnect instead of writing to a closing socket and triggering `write after end` errors.
- **Late-response handling** — Timed-out send/list requests no longer disconnect the client, and delayed list responses can no longer contaminate a later request with stale data.
- **Config validation** — Invalid intercom config values are now reported and ignored instead of silently producing a broken runtime config.

## [0.1.0] - 2026-03-12

### Added
- **`ask` action** — `intercom({ action: "ask", to, message })` now sends a message and blocks until the recipient replies, returning the reply as the tool result. Includes a 10-minute timeout, abort handling, disconnect handling, and shutdown cleanup.
- **Exact reply hints** — Incoming messages can now include a ready-to-run reply command that uses the sender's exact session ID as `to` and the original message ID as `replyTo`, making synchronous `ask`/reply flows reliable.
- **Attachment body rendering for incoming messages** — Incoming attachment contents are now appended to the agent-visible message body so recipients can read attached file/snippet/context content directly.
- **Planner/worker workflow documentation** — README now documents the intended planner-worker loop, including `send` vs `ask`, clarification patterns, and reply-hint behavior.

### Changed
- **Session target resolution** — `send` and `ask` now resolve a unique case-insensitive session name to its exact session ID before sending. Ambiguous names are rejected instead of guessed.
- **Duplicate-name presentation** — Session labels are now disambiguated consistently across `list`, the session picker, the compose overlay, and send notifications by appending a short session ID when names collide.
- **Send confirmation dialog** — Confirmation text now includes attachment content previews and `replyTo` metadata so outgoing messages are reviewed accurately before sending.
- **Inline message rendering** — The custom inline renderer now shows the fully rendered message body, optional reply command, attachment summaries, and reply metadata consistently with what the agent receives.

### Fixed
- **False `ask` completions from unrelated messages** — Reply matching now requires an exact `replyTo` match and the expected sender, preventing unrelated incoming messages from unblocking a waiting `ask`.
- **Self-targeted messages** — `send` and `ask` now reject attempts to message the current session instead of allowing loops or self-waits.
- **Undelivered `ask` cleanup** — If an `ask` message is not delivered, the waiting state is torn down cleanly instead of lingering.
- **Inline renderer/body mismatch** — The custom message renderer now matches the actual delivered message body for messages with attachments instead of showing a reduced view.
- **Duplicate-name ambiguity when self shares a name** — Duplicate-name detection now considers all connected sessions, so another session is still disambiguated when it shares a name with the current session.
- **`broker/client.ts` `sessions` switch scoping** — Braced the `sessions` case to avoid block-scoping hazards in the message handler.
