# The session state machine

The declared state model every other part emits into: caused transitions, open entries with ages,
the durable append-only log they land in, and the coverage tables that make "every hook wired or
declined" auditable. The package overview is [architecture.md](architecture.md); how transitions
ride the wire is in [protocol.md](protocol.md).

## Two machines, two altitudes

Periscope's machine speaks the SDK's session lifecycle and lives in memory, per host, one per
session. A controller's machine speaks the controller's own vocabulary and consumes Periscope's
transitions as input. The host emits valid, caused transitions and detects unpaired entries; it
never learns a controller's word and never derives a controller's state. A consumer that finds
itself adding a status field has found a missing state in this model, not a local column.

## The vocabulary (`src/state/model.ts`)

Seven states: `spawning`, `ready`, `working`, `idle`, `errored`, `interrupted`, `ended`. `ready`
means the agent reported itself (`system/init`, the only source of the session id, the CLI version,
the model, the tool, skill and plugin inventory and `apiKeySource`). Init arrives mid-turn, so a
real trace reads `working` then `ready` then `working`: `UserPromptSubmit` fires before
`system/init`. A session created but never prompted sits in `spawning` until its first turn, which is
the interactive session a controller opens and leaves for a person to type into; that missing `ready`
is what makes the emits-nothing-until-prompted behaviour legible instead of a hang. From its first
turn a session has its runtime's start window to report itself, on the host's path as through
`registry.open()`, or it ends with the `start_timed_out` event. The window is the runtime's own
(`startWindowFor`): 60 s, and 180 s for opencode, whose open loads its SDK and creates its whole server
in a process of the session's own before its plugins answer. An embedder's `startTimeoutMs` is one
window for every runtime. The open of a Codex, Qwen Code, pi, Copilot or opencode session has a budget
of its own, 10 s below its window: 50 s, and 170 s for opencode. Each of its steps is given what the
budget has left, at most the step's own bound, and an open slower than that ends the session naming the
step it was on: `the opencode open did not finish session.create within 170000ms`. Should the start
window end first, its words name the window, the step the open waits on and how long it has run:
`the agent did not report itself within 180000ms (opencode open: waiting on model.list, 178s in)`.

The CLI re-sends `system/init` on every turn with current values; on Claude Code 2.1.284, one turn
gave one init and two gave two. Only the first records `ready`. A later one records nothing and
refreshes the session's facts instead (the model, the permission mode, the inventories), which is
how a model switch reaches them; the id stays.

A Codex session reports itself with `thread/started`, which makes it `ready` and carries the
thread id as the session id; a turn is `turn/started` to `working` and `turn/completed` to `idle`,
`interrupted` or `errored` by its status. The arm that reads them is `src/state/codex-observer.ts`.

A Qwen Code session is `ready` once its CLI answers the host's `initialize`, the answer naming the
session id: the CLI writes `system/init` at the start of each user message it processes, never
before the first. Each `system/init` makes the session `working`, and its `result` makes it `idle`,
`interrupted` (the CLI's `Operation cancelled.`) or `errored`. A tool's entry opens on the assistant's
`tool_use` and closes on its `tool_result`; only the main thread moves the session. The arm that reads
them is `src/state/qwen-observer.ts`.

A pi session is `ready` once pi answers the host's `get_state`, which the host asks only after its
extension has said hello and pi's commands were read; the answer names the session id. A run is
`agent_start` to `working` and `agent_settled` to `idle`, `interrupted` (pi says the run was aborted)
or `errored` (the run's last answer ended on an error); a prompt pi did not take (`success: false`)
makes it `errored`. A tool's entry opens on `tool_execution_start` and closes on
`tool_execution_end`. The arm that reads them is `src/state/pi-observer.ts`.

Two notes for a consumer of the `ended` edge:

- A refused open is emitted as `spawning` to `ended` with cause `{ kind: 'refusal', event: <reason> }`.
  No machine ever existed, so it is the one transition the host composes by hand: `sessionId: null`,
  `correlationId` the controller's handle, `seq: 1`, the refusal's detail carried whole. It rides
  the ordinary `StateTransitionUpdate` lane.
- The host's `ended` is the controller's fact. A controller ends its own record of the session on
  it, the refused open included, and never waits for a second signal.

Six activity kinds, structured `{ kind, name }` and never composed strings: `tool`, `subagent`,
`permission`, `elicitation`, `requesting`, `compacting`. `formatActivity()` makes the display
string; the structure is the truth. There is no activity for "escalated to a human": that is a
judgement the host cannot make.

`SessionLifecycle` (`provisioning`, `live`, `ended`, in `src/sessions/session.ts`) is an input to
this machine; lifecycle changes arrive as `cause.kind: 'process'`. It is not a peer model, and the
two are not symmetric.

## The transition record

```
{ sessionId, seq, at, from, to, activity,
  cause: { kind, event, detail },        // kind: hook | sdk-message | control | timeout | process | refusal | agent-event
  where: { worktree, branch, cwd },
  controlTier? }                         // the first transition into ready only
```

- `controlTier` (`{ level, degrades }`) is stated on the session's first transition into `ready` and
  on no other, never carried forward: the tier the session's runtime starts at, from the same
  lookup the hello's runtimes list reads ([protocol.md](protocol.md), the control tier).

- `cause` is compile-closed and required. `CauseEvent` is the union of the hook events, the message
  discriminators, `CONTROL_EVENTS`, `PROCESS_EVENTS`, `TIMEOUT_EVENTS`, `AGENT_EVENTS` and
  `RefusalReason`; a transition that cannot name its cause does not compile.
- `refusal` is the sixth kind because a denial and an outage cannot be told apart with five: a deny
  is `control/permission_denied`, an outage is `refusal/permission-decision-unavailable`, different
  in kind and in event, never only in prose. `detail` is for people and is never branched on. It is
  sent whole where the transition fits a frame. A transition that would not fit (a failure whose own
  words run past a frame, most often on `errored`) has its detail cut by as much as it is over and
  ends ` [cut to fit a frame]`, so the transition itself always arrives.
- `agent-event` is the seventh: an event a runtime other than Claude reported in its own vocabulary,
  named `{runtime}:{native name}`. Codex's are `codex:` and the notification's method, one per
  notification `CODEX_COVERAGE` wires (`AGENT_EVENTS`); an item's kind rides `detail`, never the
  name. Qwen Code's are `qwen-code:` and the message's type, with its subtype where it has one
  (`qwen-code:system/init`, `qwen-code:result`), or the answer to one of the host's own control
  requests by its subtype (`qwen-code:initialize`, the answer that makes it `ready`), one per row
  `QWEN_COVERAGE` wires. pi's are `pi:` and the event's type (`pi:agent_start`, `pi:agent_settled`),
  or the host's own command its answer is to (`pi:get_state`, the answer that makes it `ready`), one
  per event or command row `PI_COVERAGE` wires. Copilot's are `copilot:` and the session event's type
  (`copilot:user.message`, which starts a run, and `copilot:session.idle`, which ends it), one per row
  `COPILOT_COVERAGE` wires; its first `ready` is named by the `session.start` or `session.resume` its
  proven open followed. opencode's are `opencode:` and the event's type
  (`opencode:session.execution.started`, which starts a run, and `opencode:session.execution.succeeded`,
  `failed` or `interrupted`, which end it), one per row `OPENCODE_COVERAGE` wires; its first `ready` is
  named `opencode:session.created`, once its open is proven. A hook event such a runtime reports in
  Claude's spelling keeps the kind `hook`.
- `kind` and `event` are validated independently, never as a pair: `nameable()`
  (`src/state/machine.ts`) accepts `{ kind: 'hook', event: 'permission_denied' }` although it is
  incoherent. Coherence is the author's job, stated at `CONTROL_EVENTS`.
- `Interrupt` names who stopped a turn: a person or a client, another session, or the system. A session that
  was working reads `interrupted`. It fires for an interrupt the host sends (measured on Claude Code
  2.1.357).
- A subagent's compaction is not the session's. Its `PreCompact` and `PostCompact` hooks carry the
  subagent's id, so they open and close nothing and no `compaction` fact is sent for them.
- Some records move nothing: a transition to the state the session is already in, recorded for its
  cause. Three kinds exist.
  - `PostModelSwitch` names both models, who asked, the prompt cache's warmth and TTL, and the
    estimated cost of re-caching the context.
  - `system/model_refusal_no_fallback` names the model and, when the agent gives one, the refusal
    category.
  - A `session_configure` the agent refused is recorded as `refusal/session-configure-failed`.
    `PreModelSwitch` is answered, never recorded: a switch that is denied or refused never happened.
    A refusal that does fall back is reported by the SDK as `PostModelSwitch` with source `auto`,
    after the fact; `PreModelSwitch`'s sources exclude `auto`, so the host's answer is never asked.
- `where` carries forward across transitions and updates on `CwdChanged`; `src/host/git-facts.ts`
  reads worktree and branch read-only and understands the linked-worktree `.git` file. The
  `spawning` transition's `where.cwd` is the workspace the session got, and that property is
  pinned.

## The state is the record

`SessionStateMachine` has no backing fields: `state`, `activity`, `sessionId` and `where` all derive
from the last recorded transition, and the commit has one assignment, no branches and one exit
(`pins/state-record.test.ts`). A path that skips the record therefore also fails to change the
state, so suppression is self-defeating instead of silent. Two laws follow: a state record and a
control signal never share a guard, and no state is inferred from the absence of something.

`record()` never throws, deliberately. Every hook handler is wrapped in `try/catch` (a throwing hook
is fail-open in the SDK), so a throw from the emitter would be swallowed by the safety wrapper and
the transition would vanish. Loud means refused, counted and reported on `onRejected`; emission
rides outside the deny path's wrapper.

## Open entries are aged, never silently reconciled

Entry operations are `open`, `close`, `background` and `abandon-open`. Every entry gets an exit or
is surfaced open with an age. A session sitting in `tool:Bash` for forty minutes is the most useful
thing this layer can say, and cleanup may mark an entry abandoned but never erase that it happened.
Backgrounding: an entry moves to the background set at the moment it backgrounds, with a cause
(`task_updated`'s `is_backgrounded`), still owes an exit (`task_notification`), and a session with
only background work is `idle`; it can take a new prompt while a build runs.

For a denied tool call `PostToolUse` does not fire; `PostToolBatch` is the entry backstop (its
`tool_calls` includes denied ids) and it records "closed by the end of its batch". It never says
denied. The denial itself is the gate's own `control/permission_denied` transition
([gate.md](gate.md)).

A transition recorded before `system/init` has `sessionId: null`, and a `SessionFrame` requires a
non-empty id; the frame's `sessionId` is the controller's handle for exactly this reason. The one
pre-init transition that rides the wire is the refused open above: the frame carries the
controller's handle, the body carries `sessionId: null`.

## Where a transition ends up

Three destinations, not interchangeable:

| Destination                                           | What it holds                                         | The rule                                                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `TransitionStore` (`src/state/store.ts`)              | A bounded in-memory ring, rejections included         | It drops its oldest once a session outruns the window; never the record of anything                                              |
| The wire                                              | Every recorded transition, whichever lane produced it | `forwardSession` subscribes to `machine.onTransition`, so a hold, a deny, an outage and a local refusal all reach the controller |
| The durable log (`src/persistence/transition-log.ts`) | The keepable record                                   | Append-only; the single point of truth for locally-decided refusals                                                              |

Append-only is load-bearing. The ring overwrites and the wire is delivery, not storage, so the
durable log is the only place a path-jail denial, a boundary command, a credential-path read or an
unconvertible tool descriptor survives at all. A tidy-up here does not lose a log line; it loses
the only evidence that the gate ever ran.

- `markAbandoned` appends, never edits. It writes a new record carrying the reason; a reconciler
  that quietly closed the entry would destroy the forty-minute sentence above.
- The cause survives the round trip or the read refuses. The encoder writes all three parts and the
  decoder rejects an entry that lost any of them rather than substituting a plausible default.
- Deltas never enter it (declared in `MESSAGE_ROUTING`), and that half of the replay rule points
  the opposite way from retransmission ([protocol.md](protocol.md)). Both halves are pinned.

## The coverage tables

`src/state/coverage.ts` lists every hook event and every `SDKMessage` discriminator as wired or
declined, each row carrying its reason. Count the tables; never carry the numbers. They are kept
honest three ways: `satisfies Record<HookEvent, CoverageRow>` breaks the build when the SDK adds an
event; `pins/hook-coverage.test.ts` parses the unions out of the installed `sdk.d.ts` itself, with a
positive control on the parser; and `observationHooks()` derives its registrations from the table,
pinned to match. An event absent from the table is a gap, not a default.

The table answers "does this move the machine". `MESSAGE_ROUTING` (`src/control/stream-routing.ts`)
answers "does this go on the wire". They disagree in both directions on purpose (`stream_event` is
declined here and forwarded there; `session_state_changed` is wired here and declined there) and
must never be merged. The fact lift is a third reader with rows of its own: it reads messages this
table declines (`system/background_tasks_changed`, `stream_event`) for the facts they
carry, and they still move nothing here ([protocol.md](protocol.md), the fact layer).

A model request is one entry, `requesting`. The CLI states its start (`system/status` with
`status: 'requesting'`, at every request) and sends no status at its end: a null status arrives for a
compaction's end and for a permission-mode change, not for a request (read from the bundled CLI's
code and recorded on Claude Code 2.1.325). So the request is closed by its answer, the session's own
`assistant` message (a sub-agent's closes nothing), and a request that got no answer is closed by the
turn's end, `Stop` or `result`, whichever arrives. A session never carries an open model request
after its turn.

A status names no thread (`SDKStatusMessage` carries no parent id), so if the CLI sent `requesting`
for a sub-agent's model requests the session would read as requesting for the sub-agent's whole run.
It does not: the status is built from the session's own query alone (the bundled CLI's code), and a
recorded turn on Claude Code 2.1.325 whose sub-agent made its own model requests carried two
statuses, the session's own two, with none between the sub-agent's start and its stop. The trace
live probe's sub-agent test holds that, so a CLI that starts sending them turns it red.

The runtime wins over the types. Four wired events are measured not to fire under an SDK-hosted
session whose calls the hooks decide: `SessionStart` (take the start receipt from `system/init`),
`PermissionRequest` and `PermissionDenied` (a hook-authored deny blocks while both stay silent), and
`system/session_state_changed` (`Stop` and `result` are the observed turn boundaries). Measured
again on Claude Code 2.1.325: a turn whose Bash call the hook denied fired `UserPromptSubmit`,
`PreToolUse`, `PostToolBatch` and `Stop`, and none of the four. The rows stay wired, because "wired
and not observed" is a question and "declined" closes one, and each says "measured not to fire" at
the row. Re-measure before relying on any of the four (`agent-controls.live.test.ts`).

`PermissionRequest` does fire where a hook leaves a call to the CLI's own permission flow: the gate
allowed without granting (`grantOnAllow: false`) in a mode that asks. Recorded on Claude Code 2.1.325,
in this order for one call: its `PreToolUse`, then `PermissionRequest`, then either the
`system/permission_denied` message and an error result when nobody grants it (the `PermissionDenied`
hook stays silent), or the tool's `PostToolUse` when a hook grants it. So the `permission:<toolName>`
entry that `PermissionRequest` opens is closed by the denial, whichever of the message and the hook
reports it, once; or by the end of a call of that tool, which is the sign it was granted. A call's
`PreToolUse` closes no permission: it comes before that call's own request, so one outstanding then is
another call's. `PeriscopeHost` grants on allow, so its sessions open none of these entries.

`src/state/codex-coverage.ts` does the same for Codex: `CODEX_COVERAGE` lists every notification,
server request and item kind the pinned app-server declares, wired or declined with a reason, an
experimental one declined as such. `pins/codex-coverage.test.ts` holds it to
`contracts/codex-protocol-names.json` in both directions, holds `AGENT_EVENTS` equal to the wired
notifications, and drives every wired one through a real machine.

`src/state/qwen-coverage.ts` does the same for Qwen Code: `QWEN_COVERAGE` lists every message type,
system subtype, stream event, content block, control request the CLI sends and answer to the host's
own, wired or declined with a reason. `pins/qwen-coverage.test.ts` holds it to
`contracts/qwen-code-names.json` in both directions, holds the `qwen-code:*` entries of `AGENT_EVENTS`
equal to the wired rows, and drives every wired one through a real machine.

`src/state/pi-coverage.ts` does the same for pi: `PI_COVERAGE` lists every event, RPC record, RPC
command, extension UI method and message delta the pinned release declares, wired or declined with a
reason. `pins/pi-coverage.test.ts` holds it to `contracts/pi-names.json` in both directions, holds
the `pi:*` entries of `AGENT_EVENTS` equal to the wired event and command rows, and drives every
transition the arm makes through a real machine.

`src/state/copilot-coverage.ts` does the same for Copilot: `COPILOT_COVERAGE` lists every session event
the pinned SDK declares, wired or declined with a reason. `pins/copilot-coverage.test.ts` holds it to
`contracts/copilot-names.json` in both directions, holds the `copilot:*` entries of `AGENT_EVENTS` equal
to the wired rows, and drives every transition the arm makes through a real machine. Only the session's
own thread moves its state: an event a sub-agent sent rides its native message alone.

`src/state/opencode-coverage.ts` does the same for opencode: `OPENCODE_COVERAGE` lists every event the
pinned SDK's stream declares, wired or declined with a reason. `pins/opencode-coverage.test.ts` holds it to
`contracts/opencode-names.json` in both directions, holds the `opencode:*` entries of `AGENT_EVENTS` equal
to the wired rows, and drives every transition the arm makes through a real machine. Only the session's own
events move its state: an event of a subagent's session, or of the server itself, rides its native message
alone.

A Codex, Qwen Code, pi, Copilot or opencode session's gate records on the same machine. Its decisions take the five outcomes' causes, as a
Claude call's do; a residual path it names (a degrade) is a same-state transition with cause
`refusal/<degrade>`, recorded once per call (`observer.refused`, the lane a refused configure uses);
and the degrades known when the session opens join the tier its first `ready` states
(`SessionObserver.stateSpawnDegrades`), which does nothing once that transition is recorded.

## The reporter is not a roster

`SessionStateReporter` enumerates this host's sessions with state, activity and open-entry ages:
the raw material a controller's roster aggregates. It has no predicate, no search and no notion of
which sessions are interesting; a host that judges gets rebuilt per product. Do not grow it one.

## Where things live

| Path                                | What                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/state/model.ts`                | States, activities, the closed cause vocabularies, `SessionTransition`, `OpenEntry`                           |
| `src/state/machine.ts`              | `SessionStateMachine`: derive from the last transition; `record`, `onTransition`, `onRejected`                |
| `src/state/observer.ts`             | The one translation site from SDK hooks and messages to transition requests, and the compaction report        |
| `src/state/store.ts`                | `TransitionStore`, the bounded in-memory ring that retains rejections and drops its oldest                    |
| `src/persistence/transition-log.ts` | The durable append-only log; `markAbandoned`; the cause-survives-or-refuse decoder                            |
| `src/state/coverage.ts`             | `HOOK_COVERAGE` and `MESSAGE_COVERAGE`, wired or declined with reasons                                        |
| `src/state/codex-coverage.ts`       | `CODEX_COVERAGE`, every Codex notification, server request and item kind, wired or declined                   |
| `src/state/codex-observer.ts`       | The Codex arm: its messages to transition requests and the compaction report                                  |
| `src/state/qwen-coverage.ts`        | `QWEN_COVERAGE`, every Qwen Code message, subtype, stream event, block and control request, wired or declined |
| `src/state/qwen-observer.ts`        | The Qwen Code arm: its messages to transition requests                                                        |
| `src/state/pi-coverage.ts`          | `PI_COVERAGE`, every pi event, RPC record, RPC command, UI method and delta, wired or declined                |
| `src/state/pi-observer.ts`          | The pi arm: its messages to transition requests and the compaction report                                     |
| `src/state/reporter.ts`             | Enumeration of this host's sessions                                                                           |
| `src/host/hooks.ts`                 | `observationHooks()`, derived from the table, and `mergeHooks()`                                              |
| `src/host/git-facts.ts`             | Read-only `where`, including the linked-worktree `.git` file                                                  |
| `src/pins/state-record.test.ts`     | The no-suppressing-branch structural pin                                                                      |
