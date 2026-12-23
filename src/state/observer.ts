/**
 * The one translation site: the SDK's events become this package's transitions here and nowhere
 * else.
 *
 * What is consumed and what is not is decided by `coverage.ts`, not by this file. Every hook
 * event and every message shape has a row there saying wired or declined, with a reason. This file
 * implements the wired half; reading it alone will not tell you what was skipped, which is exactly
 * why the table exists separately.
 *
 * It translates; it does not interpret. Nothing here knows what a session is for. It knows a
 * tool call started and stopped, that a turn ended cleanly or badly, and that a task stopped
 * holding the session. What any of that means is a controller's question.
 *
 * It never throws and never decides a permission. Every handler returns an empty hook output —
 * the decision path is a separate handler on the same event, and the SDK runs both.
 */
import type { HookInput, SDKMessage } from '../host/agent-process.js';
import type { Result } from '../core/result.js';
import type {
  ControlTier,
  ControlTierLevel,
  MessageEventName,
  SessionTransition,
  TransitionCause,
  TransitionWhere,
} from './model.js';
import type { EntryOp, SessionStateMachine, TransitionRequest } from './machine.js';
import type { CodexMessage } from '../host/codex-wire.js';
import { CodexArmState, codexRequestsFor } from './codex-observer.js';
import type { QwenMessage } from '../host/qwen-wire.js';
import { QwenArmState, qwenRequestsFor } from './qwen-observer.js';
import type { PiMessage } from '../host/pi-wire.js';
import { PiArmState, piRequestsFor } from './pi-observer.js';
import type { CopilotMessage } from '../host/copilot-wire.js';
import { CopilotArmState, copilotRequestsFor } from './copilot-observer.js';
import type { OpencodeMessage } from '../host/opencode-wire.js';
import { OpencodeArmState, opencodeRequestsFor } from './opencode-observer.js';

/**
 * How this observer keys a permission entry. `PermissionRequest` carries no tool_use_id — see below.
 *
 * The name key belongs to this file's own lane and to nobody else. `PermissionRequest` opens it. A
 * denial exits it, reported by the `PermissionDenied` hook or by the `system/permission_denied`
 * message, whichever the CLI sends; a grant exits it at the end of a call of that tool, since the CLI
 * asks after a call's `PreToolUse` and runs the tool only once it is granted. The gate keys its hold
 * entry by tool_use_id (`gate/outcome.ts`), so nothing here can touch a hold whose decision is still
 * outstanding.
 */
const permissionEntry = (toolName: string): string => `permission:${toolName}`;
/** How many denials one session remembers having recorded, to tell a denial's second report from a new one. */
const MAX_REPORTED_DENIALS = 512;
/** One compaction at a time per session, from either of the two sources that report it. */
const COMPACTION_ENTRY = 'compaction';
/** The model-request lane, driven by SDKStatus. */
const REQUEST_ENTRY = 'request';

/**
 * A compaction began or finished, as the source that moved the compaction entry reported it.
 *
 * `started` when a source opens the entry while it is closed, `ended` when one closes it while it is
 * open; a second source reporting the same moment moves nothing and reports nothing. The figures are
 * the moving source's own and null where it carries none: the two hooks carry the trigger, the
 * boundary message carries the trigger and the token counts, the status message carries neither.
 */
export interface CompactionReport {
  readonly status: 'started' | 'ended';
  readonly trigger: 'manual' | 'auto' | null;
  readonly tokensBefore: number | null;
  readonly tokensAfter: number | null;
  /**
   * On `ended`, whether the compaction completed or failed, where the source that ended it says: the
   * status message states its result, and a boundary or the hook after a compaction means it completed.
   * Absent on `started`, and from a source that states neither.
   */
  readonly outcome?: 'completed' | 'failed';
  /**
   * The native id of what reported the compaction, where the source has one: a Codex compaction is
   * an item, and its fact names the item. Absent for Claude, whose sources are hooks and messages.
   */
  readonly sourceId?: string;
}

export type CompactionListener = (report: CompactionReport) => void;

/** What one compaction source states about the compaction, before it is known whether it moved it. */
type CompactionFigures = Omit<CompactionReport, 'status'>;

/** What an observer is told about its session at construction. */
export interface SessionObserverOptions {
  /**
   * The control tier the session starts at, stated on its first transition into `ready`. The
   * composer resolves it from the session's runtime; absent, the transition states none.
   */
  readonly controlTier?: ControlTier | null;
}

/**
 * Translates one session's SDK events into transitions on its machine.
 *
 * Per session because it holds the one correlation the SDK does not give for free: a background
 * task is reported by `task_id`, while the entry it belongs to was opened under the tool's
 * `tool_use_id`, and only `task_started` carries both.
 */
export class SessionObserver {
  readonly #machine: SessionStateMachine;
  /** task_id -> the entryId that task's work is recorded under. */
  readonly #taskEntries = new Map<string, string>();
  /** The calls whose denial has been recorded, by tool_use_id: the CLI may report one denial twice. */
  readonly #reportedDenials = new Set<string>();
  /** Whether the agent has reported itself; only its first init message says the session is ready. */
  #reported = false;
  readonly #compactionListeners = new Set<CompactionListener>();
  #controlTier: ControlTier | null;
  /** What the Codex lane remembers; untouched on a Claude session. */
  readonly #codex = new CodexArmState();
  /** What the Qwen Code lane remembers; untouched on any other session. */
  readonly #qwen = new QwenArmState();
  /** What the pi lane remembers; untouched on any other session. */
  readonly #pi = new PiArmState();
  /** What the Copilot lane remembers; untouched on any other session. */
  readonly #copilot = new CopilotArmState();
  /** What the opencode lane remembers; untouched on any other session. */
  readonly #opencode = new OpencodeArmState();

  constructor(machine: SessionStateMachine, options: SessionObserverOptions = {}) {
    this.#machine = machine;
    this.#controlTier = options.controlTier ?? null;
  }

  get machine(): SessionStateMachine {
    return this.#machine;
  }

  /** The first record of a session's life: someone asked for a process. */
  created(detail: string): Result<SessionTransition> {
    return this.#machine.record({
      to: 'spawning',
      cause: { kind: 'control', event: 'create_requested', detail },
    });
  }

  /** A turn was queued. Distinct from `UserPromptSubmit`, which is the agent confirming it. */
  promptSubmitted(detail: string): Result<SessionTransition> {
    return this.#machine.record({
      to: this.#machine.state === 'spawning' ? 'spawning' : 'working',
      cause: { kind: 'control', event: 'prompt_submitted', detail },
    });
  }

  interrupted(detail: string): Result<SessionTransition> {
    return this.#machine.record({
      to: 'interrupted',
      cause: { kind: 'control', event: 'interrupt_requested', detail },
    });
  }

  /**
   * The process is over, however it ended.
   *
   * Every still-open entry is marked abandoned here, not deleted. A session that died holding a
   * tool call is the most useful thing this model can report, and erasing the entry to tidy up
   * would destroy precisely that. The mark carries the reason and the entry keeps its age.
   */
  ended(cause: TransitionCause): Result<SessionTransition> {
    return this.#machine.record({
      to: 'ended',
      cause,
      entry: { op: 'abandon-open', reason: `the session ended (${cause.event}) with this entry still open` },
    });
  }

  /**
   * Degrades known before the session's first `ready`, added to the tier that transition states, and the
   * level that tier drops to with them where the runtime's own level promised what they take away. Once
   * it is stated this does nothing: a degrade found later rides the state lane on its own.
   */
  stateSpawnDegrades(names: readonly string[], level?: ControlTierLevel): void {
    if (this.#reported || this.#controlTier === null || names.length === 0) return;
    const degrades = [...this.#controlTier.degrades];
    for (const name of names) if (!degrades.includes(name)) degrades.push(name);
    this.#controlTier = { level: level ?? this.#controlTier.level, degrades };
  }

  /** A named condition the host itself produced — a decision path that failed rather than denied. */
  refused(cause: TransitionCause): Result<SessionTransition> {
    return this.#machine.record({ to: this.#machine.state, cause });
  }

  /** The working directory moved under the session, so every later transition must carry the new one. */
  relocated(where: TransitionWhere, cause: TransitionCause): Result<SessionTransition> {
    return this.#machine.record({ to: this.#machine.state, cause, where });
  }

  // -------------------------------------------------------------------------
  // The SDK message stream
  // -------------------------------------------------------------------------

  /**
   * Told each time a compaction begins or finishes, after the transition that records it. A report
   * names a moment the compaction entry moved; it adds nothing to the record and moves no state.
   */
  onCompaction(listener: CompactionListener): () => void {
    this.#compactionListeners.add(listener);
    return () => this.#compactionListeners.delete(listener);
  }

  /** Every message the agent emits. Returns what it recorded — often nothing, by the table. */
  observeMessage(message: SDKMessage): Result<SessionTransition>[] {
    const figures = messageCompactionFigures(message);
    const wasCompacting = figures !== null && this.#isOpen(COMPACTION_ENTRY);
    const recorded = this.#requestsFor(message).map((request) => this.#machine.record(request));
    if (figures !== null) this.#reportCompaction(wasCompacting, figures);
    return recorded;
  }

  /**
   * Every message a Codex process yields: Codex's lane, translated by `codex-observer.ts` and recorded
   * here, so its first `ready` carries the tier and its compaction is reported like any other. Returns
   * what it recorded.
   */
  observeCodexMessage(message: CodexMessage): Result<SessionTransition>[] {
    const outcome = codexRequestsFor(message, this.#codex, {
      state: this.#machine.state,
      controlTier: this.#controlTier,
      isOpen: (entryId) => this.#isOpen(entryId),
    });
    if (outcome.requests.some((request) => request.to === 'ready')) this.#reported = true;
    const recorded = outcome.requests.map((request) => this.#machine.record(request));
    if (outcome.compaction !== null) {
      // Codex states neither the trigger nor the token counts. This host never asks for a
      // compaction, so one it sees was the runtime's own.
      const report: CompactionReport = {
        status: outcome.compaction.status,
        trigger: 'auto',
        tokensBefore: null,
        tokensAfter: null,
        sourceId: outcome.compaction.itemId,
      };
      for (const listener of this.#compactionListeners) listener(report);
    }
    return recorded;
  }

  /**
   * Every message a Qwen Code process yields: Qwen's lane, translated by `qwen-observer.ts` and recorded
   * here, so its first `ready` carries the tier. Qwen Code reports no compaction on its stream. Returns
   * what it recorded.
   */
  observeQwenMessage(message: QwenMessage): Result<SessionTransition>[] {
    const requests = qwenRequestsFor(message, this.#qwen, {
      state: this.#machine.state,
      controlTier: this.#controlTier,
      isOpen: (entryId) => this.#isOpen(entryId),
    });
    if (requests.some((request) => request.to === 'ready')) this.#reported = true;
    return requests.map((request) => this.#machine.record(request));
  }

  /**
   * Every message a pi process yields: pi's lane, translated by `pi-observer.ts` and recorded here, so its
   * first `ready` carries the tier and its compaction is reported like any other. Returns what it
   * recorded.
   */
  observePiMessage(message: PiMessage): Result<SessionTransition>[] {
    const outcome = piRequestsFor(message, this.#pi, {
      state: this.#machine.state,
      controlTier: this.#controlTier,
      isOpen: (entryId) => this.#isOpen(entryId),
    });
    if (outcome.requests.some((request) => request.to === 'ready')) this.#reported = true;
    const recorded = outcome.requests.map((request) => this.#machine.record(request));
    if (outcome.compaction !== null) {
      // pi states the trigger and, at the end, what it counted before; what is left it only estimates.
      const report: CompactionReport = {
        status: outcome.compaction.status,
        trigger: outcome.compaction.trigger,
        tokensBefore: outcome.compaction.tokensBefore,
        tokensAfter: null,
        ...(outcome.compaction.outcome === undefined ? {} : { outcome: outcome.compaction.outcome }),
      };
      for (const listener of this.#compactionListeners) listener(report);
    }
    return recorded;
  }

  /**
   * Every message a Copilot process yields: Copilot's lane, translated by `copilot-observer.ts` and recorded
   * here, so its first `ready` carries the tier and its compaction is reported like any other. Returns what
   * it recorded.
   */
  observeCopilotMessage(message: CopilotMessage): Result<SessionTransition>[] {
    const outcome = copilotRequestsFor(message, this.#copilot, {
      state: this.#machine.state,
      controlTier: this.#controlTier,
      isOpen: (entryId) => this.#isOpen(entryId),
    });
    if (outcome.requests.some((request) => request.to === 'ready')) this.#reported = true;
    const recorded = outcome.requests.map((request) => this.#machine.record(request));
    if (outcome.compaction !== null) {
      // Copilot states the trigger, the tokens before and, at the end, the tokens after and its success.
      const report: CompactionReport = {
        status: outcome.compaction.status,
        trigger: outcome.compaction.trigger,
        tokensBefore: outcome.compaction.tokensBefore,
        tokensAfter: outcome.compaction.tokensAfter,
        ...(outcome.compaction.outcome === undefined ? {} : { outcome: outcome.compaction.outcome }),
      };
      for (const listener of this.#compactionListeners) listener(report);
    }
    return recorded;
  }

  /**
   * Every message an opencode process yields: opencode's lane, translated by `opencode-observer.ts` and
   * recorded here, so its first `ready` carries the tier and its compaction is reported like any other.
   * Returns what it recorded.
   */
  observeOpencodeMessage(message: OpencodeMessage): Result<SessionTransition>[] {
    const outcome = opencodeRequestsFor(message, this.#opencode, {
      state: this.#machine.state,
      controlTier: this.#controlTier,
      isOpen: (entryId) => this.#isOpen(entryId),
    });
    if (outcome.requests.some((request) => request.to === 'ready')) this.#reported = true;
    const recorded = outcome.requests.map((request) => this.#machine.record(request));
    if (outcome.compaction !== null) {
      // opencode states the trigger and no token figures; its end is one of two events, by how it came out.
      const report: CompactionReport = {
        status: outcome.compaction.status,
        trigger: outcome.compaction.trigger,
        tokensBefore: null,
        tokensAfter: null,
        ...(outcome.compaction.outcome === undefined ? {} : { outcome: outcome.compaction.outcome }),
      };
      for (const listener of this.#compactionListeners) listener(report);
    }
    return recorded;
  }

  /** A report when the compaction entry moved across one source's records, and nothing otherwise. */
  #reportCompaction(wasCompacting: boolean, figures: CompactionFigures): void {
    const compacting = this.#isOpen(COMPACTION_ENTRY);
    if (compacting === wasCompacting) return;
    // An outcome is an end's: a source that opens the compaction says nothing of how it comes out.
    const { outcome, ...stated } = figures;
    const report: CompactionReport = compacting
      ? { status: 'started', ...stated }
      : { status: 'ended', ...stated, ...(outcome === undefined ? {} : { outcome }) };
    for (const listener of this.#compactionListeners) listener(report);
  }

  #requestsFor(message: SDKMessage): TransitionRequest[] {
    // Each branch names its own event, typed against the declared vocabulary, so a message this
    // file records under an event nobody declared fails to compile instead of being refused at run
    // time as unnamed.
    const cause = (event: MessageEventName, detail: string): TransitionCause => ({
      kind: 'sdk-message',
      event,
      detail,
    });

    if (message.type === 'system' && message.subtype === 'init') {
      // The CLI re-sends its init with current values at every later turn. Only the first one is the
      // agent reporting itself; a later one arrives mid-turn, and recording `ready` there would move
      // a working session backwards. The session refreshes its facts from it instead.
      if (this.#reported) return [];
      this.#reported = true;
      return [
        {
          to: 'ready',
          sessionId: message.session_id,
          cause: cause(
            'system/init',
            `the agent reported itself: ${message.model} on CLI ${message.claude_code_version}`,
          ),
          // The session's tier is stated once, here, where the session first says what it is.
          ...(this.#controlTier === null ? {} : { controlTier: this.#controlTier }),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'status') {
      return statusRequests(message, (detail) => cause('system/status', detail));
    }

    if (message.type === 'system' && message.subtype === 'session_state_changed') {
      // `requires_action` maps to `working`, not to a state of its own: what it requires is
      // already carried by the open permission or elicitation entry, and a second representation
      // of one fact is how two vocabularies start.
      const to = message.state === 'idle' ? 'idle' : 'working';
      return [
        {
          to,
          cause: cause('system/session_state_changed', `the agent reported session state ${message.state}`),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      return [
        {
          to: this.#machine.state,
          entry: { op: 'close', entryId: COMPACTION_ENTRY },
          cause: cause(
            'system/compact_boundary',
            `compaction completed (${message.compact_metadata.trigger})`,
          ),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'task_started') {
      // No transition of its own — this is where the join is learned. The entry itself was opened
      // by PreToolUse under the tool_use_id, which is the id every later report has to resolve to.
      const entryId = message.tool_use_id ?? `task:${message.task_id}`;
      this.#taskEntries.set(message.task_id, entryId);
      return [];
    }

    if (message.type === 'system' && message.subtype === 'task_updated') {
      return this.#taskUpdateRequests(message.task_id, message.patch, (detail) =>
        cause('system/task_updated', detail),
      );
    }

    if (message.type === 'system' && message.subtype === 'task_notification') {
      const entryId = message.tool_use_id ?? this.#taskEntries.get(message.task_id);
      if (entryId === undefined) return [];
      this.#taskEntries.delete(message.task_id);
      return [
        {
          to: this.#machine.state,
          entry: { op: 'close', entryId },
          cause: cause('system/task_notification', `background task ${message.task_id} ${message.status}`),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'worker_shutting_down') {
      return [
        {
          to: this.#machine.state,
          cause: cause('system/worker_shutting_down', `the worker is shutting down: ${message.reason}`),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
      const category =
        typeof message.api_refusal_category === 'string' ? `, category ${message.api_refusal_category}` : '';
      return [
        {
          to: this.#machine.state,
          cause: cause(
            'system/model_refusal_no_fallback',
            `the model refused and no fallback ran (${message.original_model}${category})`,
          ),
        },
      ];
    }

    if (message.type === 'system' && message.subtype === 'permission_denied') {
      // The CLI's own report that it denied a call it had asked about, which is the only report where
      // the `PermissionDenied` hook does not fire. It closes the permission the `PermissionRequest`
      // hook opened. With none of this lane's open (a denial this host's own gate made), the gate's
      // outcome is the record and this says nothing more.
      const held = permissionEntry(message.tool_name);
      if (!this.#isOpen(held) || !this.#firstReportOfDenial(message.tool_use_id)) return [];
      const kind =
        typeof message.decision_reason_type === 'string' ? ` (${message.decision_reason_type})` : '';
      return [
        {
          to: 'working',
          entry: { op: 'close', entryId: held },
          cause: cause(
            'system/permission_denied',
            `${message.tool_name} was denied${kind}: ${message.decision_reason ?? message.message}`,
          ),
        },
      ];
    }

    if (message.type === 'assistant') {
      // The CLI states a model request's start (`status: 'requesting'`) and nothing at its end, so the
      // answer is the end: the session's own assistant message closes the request it answers.
      //
      // A status names no thread: `SDKStatusMessage` carries no parent id. The CLI sends one for the
      // session's own model requests only, and none for a sub-agent's (measured on the pinned CLI, and
      // held by the trace probe's sub-agent test), so the entry a status opens is always a request of
      // the session's own, and the session's own next answer is the nearest one there is. A sub-agent's
      // message answers a request of the sub-agent's, which opened no entry here, and closes nothing.
      if (message.parent_tool_use_id !== null || !this.#isOpen(REQUEST_ENTRY)) return [];
      return [
        {
          to: 'working',
          entry: { op: 'close', entryId: REQUEST_ENTRY },
          cause: cause('assistant', 'the model answered, so its request finished'),
        },
      ];
    }

    if (message.type === 'result') {
      const clean = message.subtype === 'success';
      const startup = startupFailureOf(message);
      const why = clean
        ? `the turn completed in ${message.duration_ms}ms`
        : startup !== null
          ? `the agent did not start: ${startup}`
          : `the turn ended ${message.subtype}${'terminal_reason' in message && message.terminal_reason !== undefined ? ` (${message.terminal_reason})` : ''}`;
      return [
        {
          to: clean ? 'idle' : 'errored',
          ...this.#requestLeftOpen(),
          cause: cause('result', why),
        },
      ];
    }

    return [];
  }

  /**
   * The close of a model request still open when its turn ends: one that was interrupted, or failed,
   * got no answer to close it. Nothing when none is open, so a turn's end names no entry it did not close.
   */
  #requestLeftOpen(): { readonly entry?: EntryOp } {
    return this.#isOpen(REQUEST_ENTRY) ? { entry: { op: 'close', entryId: REQUEST_ENTRY } } : {};
  }

  /**
   * The close of a permission outstanding for `toolName` when a call of that tool has run: the CLI asks
   * after a call's `PreToolUse` and runs the tool only once it is granted, so the tool's own end is the
   * grant's sign. Nothing when none is outstanding.
   */
  #grantedPermission(toolName: string, cause: (detail: string) => TransitionCause): TransitionRequest[] {
    const held = permissionEntry(toolName);
    if (!this.#isOpen(held)) return [];
    return [
      {
        to: 'working',
        entry: { op: 'close', entryId: held },
        cause: cause(`the permission for ${toolName} was granted and the tool ran`),
      },
    ];
  }

  /** Whether this is the first report of the denial of call `toolUseId`; remembers it when it is. */
  #firstReportOfDenial(toolUseId: string): boolean {
    if (this.#reportedDenials.has(toolUseId)) return false;
    if (this.#reportedDenials.size >= MAX_REPORTED_DENIALS) {
      const oldest = this.#reportedDenials.values().next().value;
      if (oldest !== undefined) this.#reportedDenials.delete(oldest);
    }
    this.#reportedDenials.add(toolUseId);
    return true;
  }

  #taskUpdateRequests(
    taskId: string,
    patch: { readonly status?: string; readonly is_backgrounded?: boolean },
    cause: (detail: string) => TransitionCause,
  ): TransitionRequest[] {
    const entryId = this.#taskEntries.get(taskId);
    if (entryId === undefined) return [];

    // The caused moment. A task stops holding the session exactly here, because the agent said
    // so — never on a timer, never because an entry looked old. Backgrounding is not completion:
    // the entry stays open, keeps ageing, and still gets its exit from task_notification.
    if (patch.is_backgrounded === true) {
      return [
        {
          to: 'idle',
          entry: { op: 'background', entryId },
          cause: cause(`task ${taskId} was backgrounded and no longer holds the session`),
        },
      ];
    }

    if (patch.status === 'completed' || patch.status === 'failed' || patch.status === 'killed') {
      this.#taskEntries.delete(taskId);
      return [
        {
          to: this.#machine.state,
          entry: { op: 'close', entryId },
          cause: cause(`task ${taskId} ${patch.status}`),
        },
      ];
    }

    return [];
  }

  // -------------------------------------------------------------------------
  // The hook lane
  // -------------------------------------------------------------------------

  /** One hook firing. Returns what it recorded, so a caller can assert on it. */
  observeHook(input: HookInput): Result<SessionTransition>[] {
    const figures = hookCompactionFigures(input);
    const wasCompacting = figures !== null && this.#isOpen(COMPACTION_ENTRY);
    const recorded = this.#hookRequests(input).map((request) => this.#machine.record(request));
    if (figures !== null) this.#reportCompaction(wasCompacting, figures);
    return recorded;
  }

  #hookRequests(input: HookInput): TransitionRequest[] {
    const cause = (detail: string): TransitionCause => ({
      kind: 'hook',
      event: input.hook_event_name,
      detail,
    });

    switch (input.hook_event_name) {
      case 'PreToolUse':
        // A call's `PreToolUse` comes before its own permission request, so a permission outstanding
        // here is another call's: this call starting says nothing of it, and it is left open.
        return [
          {
            to: 'working',
            entry: {
              op: 'open',
              entryId: input.tool_use_id,
              activity: { kind: 'tool', name: input.tool_name },
              agentId: input.agent_id ?? null,
            },
            cause: cause(`${input.tool_name} started`),
          },
        ];

      case 'PostToolUse':
        return [
          ...this.#grantedPermission(input.tool_name, cause),
          {
            to: 'working',
            entry: { op: 'close', entryId: input.tool_use_id },
            cause: cause(`${input.tool_name} finished`),
          },
        ];

      case 'PostToolUseFailure':
        return [
          ...this.#grantedPermission(input.tool_name, cause),
          {
            to: 'working',
            entry: { op: 'close', entryId: input.tool_use_id },
            cause: cause(`${input.tool_name} failed: ${input.error}`),
          },
        ];

      case 'PostToolBatch':
        // The backstop. Closes only what is still open — emitting a close for an entry that
        // already exited would put an event in the trace that never happened.
        return input.tool_calls
          .filter((call) => this.#isOpen(call.tool_use_id))
          .map((call) => ({
            to: 'working' as const,
            entry: { op: 'close' as const, entryId: call.tool_use_id },
            cause: cause(`${call.tool_name} closed by the end of its batch`),
          }));

      case 'UserPromptSubmit':
        return [{ to: 'working', cause: cause('a turn was submitted') }];

      case 'Stop':
        return [
          {
            to: 'idle',
            ...this.#requestLeftOpen(),
            cause: cause(
              `the turn ended cleanly${
                input.background_tasks !== undefined && input.background_tasks.length > 0
                  ? ` with ${input.background_tasks.length} background task(s) still in flight`
                  : ''
              }`,
            ),
          },
        ];

      case 'StopFailure':
        return [{ to: 'errored', cause: cause(`the turn ended abnormally: ${input.error}`) }];

      case 'Interrupt':
        return [
          {
            to: this.#machine.state === 'working' ? 'interrupted' : this.#machine.state,
            cause: cause(`the turn was stopped by ${stoppedBy(input.source)} (${input.reason})`),
          },
        ];

      case 'SessionStart':
        return [{ to: this.#machine.state, cause: cause(`the session started (${input.source})`) }];

      case 'SessionEnd':
        return [
          {
            to: 'ended',
            entry: {
              op: 'abandon-open',
              reason: `the session ended (${input.reason}) with this entry still open`,
            },
            cause: cause(`the session ended: ${input.reason}`),
          },
        ];

      case 'CwdChanged':
        return [
          {
            to: this.#machine.state,
            where: { ...this.#machine.where, cwd: input.new_cwd },
            cause: cause(`the working directory moved from ${input.old_cwd}`),
          },
        ];

      case 'SubagentStart':
        return [
          {
            to: 'working',
            entry: {
              op: 'open',
              entryId: input.agent_id,
              activity: { kind: 'subagent', name: input.agent_type },
              agentId: input.agent_id,
            },
            cause: cause(`subagent ${input.agent_type} started`),
          },
        ];

      case 'SubagentStop':
        return [
          {
            to: 'working',
            entry: { op: 'close', entryId: input.agent_id },
            cause: cause(`subagent ${input.agent_type} stopped`),
          },
        ];

      case 'PreCompact':
        // A subagent has a conversation of its own, and the hook names it: the session's is not compacted.
        if (input.agent_id !== undefined) return [];
        return [
          {
            to: 'working',
            entry: { op: 'open', entryId: COMPACTION_ENTRY, activity: { kind: 'compacting', name: null } },
            cause: cause(`compaction started (${input.trigger})`),
          },
        ];

      case 'PostCompact':
        if (input.agent_id !== undefined) return [];
        return [
          {
            to: 'working',
            entry: { op: 'close', entryId: COMPACTION_ENTRY },
            cause: cause(`compaction finished (${input.trigger})`),
          },
        ];

      case 'PostModelSwitch':
        // No state change: the session is whatever it was, now on another model. What the record
        // adds is the price of the move, because the next request re-sends the whole context and a
        // warm cache on the old model does not carry over.
        return [
          {
            to: this.#machine.state,
            cause: cause(
              `the model switched from ${input.from_model} to ${input.to_model} (${input.source}); ` +
                `the prompt cache was ${input.prompt_cache_warm ? 'warm' : 'cold'} on a ${input.cache_ttl} TTL, ` +
                `${input.context_tokens} context tokens to re-send, an estimated ` +
                `$${input.estimated_cache_write_usd} to re-cache (${input.pricing} pricing)`,
            ),
          },
        ];

      case 'PermissionRequest':
        // Keyed by tool name, because `PermissionRequestHookInput` carries no tool_use_id while
        // `PermissionDeniedHookInput` does — there is no shared id to join on. Two simultaneous
        // requests for the same tool would therefore share one entry; the exit still fires and the
        // trace stays truthful, but the pair is not distinguishable. Stated rather than hidden.
        return [
          {
            to: 'working',
            entry: {
              op: 'open',
              entryId: permissionEntry(input.tool_name),
              activity: { kind: 'permission', name: input.tool_name },
              agentId: input.agent_id ?? null,
            },
            cause: cause(`a permission decision for ${input.tool_name} is outstanding`),
          },
        ];

      case 'PermissionDenied':
        // A denial. An outage in the same path arrives as cause kind `refusal` with a refusal
        // reason — two independent discriminators apart, because an infrastructure failure
        // wearing a denial's clothes impersonates a human "no", and that is the most expensive
        // confusion a controller can make. The CLI reports one denial here, as a
        // `system/permission_denied` message, or as both: the first report is the record.
        if (!this.#firstReportOfDenial(input.tool_use_id)) return [];
        return [
          {
            to: 'working',
            entry: { op: 'close', entryId: permissionEntry(input.tool_name) },
            cause: cause(`${input.tool_name} was denied: ${input.reason}`),
          },
        ];

      case 'Elicitation':
        return [
          {
            to: 'working',
            entry: {
              op: 'open',
              entryId: elicitationEntry(input.elicitation_id, input.mcp_server_name),
              activity: { kind: 'elicitation', name: input.mcp_server_name },
            },
            cause: cause(`${input.mcp_server_name} asked for input`),
          },
        ];

      case 'ElicitationResult':
        return [
          {
            to: 'working',
            entry: { op: 'close', entryId: elicitationEntry(input.elicitation_id, input.mcp_server_name) },
            cause: cause(`${input.mcp_server_name} elicitation ${input.action}`),
          },
        ];

      default:
        // Declined by coverage.ts, every one of them with a stated reason. This is not a silent
        // default: the table is the map, and an event absent from it is the gap.
        return [];
    }
  }

  #isOpen(entryId: string): boolean {
    return this.#machine.openEntries().some((entry) => entry.entryId === entryId);
  }
}

const elicitationEntry = (elicitationId: string | undefined, server: string): string =>
  `elicitation:${elicitationId ?? server}`;

/** What a compaction-source message states about the compaction, or null for any other message. */
function messageCompactionFigures(message: SDKMessage): CompactionFigures | null {
  if (message.type === 'system' && message.subtype === 'status') {
    const result = (message as { compact_result?: unknown }).compact_result;
    return {
      trigger: null,
      tokensBefore: null,
      tokensAfter: null,
      ...(result === 'failed'
        ? { outcome: 'failed' as const }
        : result === 'success'
          ? { outcome: 'completed' as const }
          : {}),
    };
  }
  if (message.type === 'system' && message.subtype === 'compact_boundary') {
    const metadata = message.compact_metadata;
    return {
      trigger: metadata.trigger,
      tokensBefore: metadata.pre_tokens,
      tokensAfter: metadata.post_tokens ?? null,
      // A boundary is written only by a compaction that produced its summary.
      outcome: 'completed',
    };
  }
  return null;
}

/** What a compaction hook states about the compaction, or null for any other hook. */
function hookCompactionFigures(input: HookInput): CompactionFigures | null {
  if (input.hook_event_name === 'PreCompact') {
    return { trigger: input.trigger, tokensBefore: null, tokensAfter: null };
  }
  if (input.hook_event_name === 'PostCompact') {
    // The hook after a compaction carries the summary it produced.
    return { trigger: input.trigger, tokensBefore: null, tokensAfter: null, outcome: 'completed' };
  }
  return null;
}

/** What a status message states: the SDK's status, and on the one that ends a compaction, its outcome. */
interface StatusReport {
  readonly status: 'compacting' | 'requesting' | null;
  readonly compact_result?: 'success' | 'failed';
  readonly compact_error?: string;
}

/**
 * `SDKStatus` -> the request/compaction lanes. Null is the exit, not an absence of information.
 *
 * A null status that says a compaction failed (`compact_result: 'failed'`) closes the compaction entry
 * as well as the request: a failed compaction is followed by no boundary and, as the SDK's types read,
 * by no `PostCompact` (whose input carries the summary a compaction produced), so this is the only exit
 * it has. A compaction that succeeded is closed by its boundary or its hook, so its end is
 * reported with the token counts the boundary states.
 */
function statusRequests(
  report: StatusReport,
  cause: (detail: string) => TransitionCause,
): TransitionRequest[] {
  const status = report.status;
  if (status === 'requesting') {
    return [
      {
        to: 'working',
        entry: { op: 'open', entryId: REQUEST_ENTRY, activity: { kind: 'requesting', name: null } },
        cause: cause('a model request is in flight'),
      },
    ];
  }

  if (status === 'compacting') {
    return [
      {
        to: 'working',
        entry: { op: 'open', entryId: COMPACTION_ENTRY, activity: { kind: 'compacting', name: null } },
        cause: cause('compaction is in flight'),
      },
    ];
  }

  const closed: TransitionRequest[] = [
    {
      to: 'working',
      entry: { op: 'close', entryId: REQUEST_ENTRY },
      cause: cause('the model request finished'),
    },
  ];
  if (report.compact_result !== 'failed') return closed;
  const error =
    typeof report.compact_error === 'string' && report.compact_error !== ''
      ? `: ${report.compact_error}`
      : '';
  return [
    ...closed,
    {
      to: 'working',
      entry: { op: 'close', entryId: COMPACTION_ENTRY },
      cause: cause(`the compaction failed${error}`),
    },
  ];
}

/** Who the `Interrupt` hook says stopped a turn, in words; a source this build does not know is named as it came. */
function stoppedBy(source: string): string {
  if (source === 'user') return 'a person or a client';
  if (source === 'session') return 'another session';
  if (source === 'system') return 'the system';
  return source;
}

/** The reason a result gives for an agent that never started, in the agent's own word; null for any other result. */
function startupFailureOf(message: SDKMessage): string | null {
  const reason = (message as { startup_failure_reason?: unknown }).startup_failure_reason;
  return typeof reason === 'string' && reason !== '' ? reason : null;
}

export type { EntryOp };
