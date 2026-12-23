/**
 * THE WIRE-VECTOR PIN: the bytes the codec writes and reads, held as a corpus on disk.
 *
 * `contracts/wire-vectors/*.json` is one file per case, language-neutral: a frame, the exact
 * `encode()` output for it, and what `decode()` answers. A controller written in another language
 * checks itself against the same files. Here, every file is re-derived from the codec on every run:
 * the version must match `PROTOCOL_VERSION`, `encode(frame)` must reproduce `wire` byte for byte,
 * and `decode(wire)` must give back the frame (or the recorded `decoded`, where the codec defaults
 * an absent member) or refuse with the named reason.
 *
 * A change to the codec, to a payload shape or to the version reddens the corpus. Accepting it is
 * `npm run contracts:update`, which sets `PERISCOPE_UPDATE_CONTRACTS=1` and makes this file
 * rewrite the corpus from the authored cases below before the checks run.
 *
 * The file's shape:
 *
 *   {
 *     "name":            "session_new.full",           // <payload kind>.<variant> or refused.<variant>
 *     "protocolVersion": 6,
 *     "frame":           { ... } | null,               // null when no frame of this build encodes to `wire`
 *     "wire":            "<exact encode() output>",
 *     "expect":          { "decode": "ok" } | { "decode": "refused", "reason": "frame-malformed" },
 *     "decoded":         { ... }                       // only when decode(wire) differs from frame
 *   }
 *
 * Top-level keys are sorted. The frame's own key order is the wire's key order and is kept as
 * authored, because `encode` is `JSON.stringify` and key order is insertion order.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { decode, encode } from '../control/codec.js';
import {
  MAX_AGENT_ENTRIES,
  MAX_AGENT_ITEM_BYTES,
  MAX_ENDPOINTS,
  MAX_FACT_TEXT_LENGTH,
  MAX_FACT_WORD_LENGTH,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_MIN,
  agentFactsUpdate,
  agentFragmentDelta,
  agentItemUpdate,
  agentMessageDelta,
  agentMessageUpdate,
  bulkDelivered,
  sessionList,
  sessionListResult,
  sessionNew,
  sessionNewRequest,
  stateTransitionUpdate,
  answerRefused,
  transcriptFailed,
  transcriptList,
  transcriptListResult,
  transcriptTail,
  hostConfigure,
  hostConfigureResult,
  transcriptTailResult,
  unsetHostConfiguration,
  wireRefusalUpdate,
  workspaceList,
  workspaceListResult,
  repositoryList,
  repositoryListResult,
  repositoryRead,
  repositoryReadResult,
  workspaceRead,
  workspaceReadResult,
  workspaceRelease,
  workspaceReleaseBulk,
  workspaceReleaseBulkResult,
  workspaceReleaseEntryResult,
  workspaceReleaseResult,
} from '../control/frames.js';
import type {
  AgentItem,
  AgentReceiptFact,
  CompactionFact,
  ControlPayload,
  ControlPayloadKind,
  Frame,
  HostAgent,
  HostAgentEntry,
  HostAgentSkills,
  HostEndpoint,
  SessionHandleFact,
  SessionPayload,
  SessionPayloadKind,
  TasksFact,
  TurnRecordFact,
  UsageSampleFact,
} from '../control/frames.js';
import type { RefusalReason } from '../core/refusal.js';
import { CODEX_RUNTIME, CONTROL_TIERS } from '../sessions/runtimes.js';
import type { SessionTransition } from '../state/model.js';

/** From dist/pins/ up to the package root, then into the corpus. */
const VECTORS_DIR = fileURLToPath(new URL('../../contracts/wire-vectors/', import.meta.url));

const UPDATE = process.env['PERISCOPE_UPDATE_CONTRACTS'] === '1';

// ---------------------------------------------------------------------------
// The file format.
// ---------------------------------------------------------------------------

type Expectation =
  | { readonly decode: 'ok' }
  | { readonly decode: 'refused'; readonly reason: string }
  | { readonly encode: 'refused'; readonly reason: string };

/** A vector whose `expect` names an encode refusal carries the frame and no wire: nothing reaches the wire. */
interface WireVector {
  readonly name: string;
  readonly protocolVersion: number;
  readonly frame: Frame | null;
  readonly wire: string | null;
  readonly expect: Expectation;
  readonly decoded?: unknown;
}

const REFUSED_PREFIX = 'refused';

/** The payload kind a vector is about, read from its name: everything before the first dot. */
function kindOf(name: string): string {
  return name.split('.')[0] ?? name;
}

/** Sorted top-level keys, two-space indentation, LF, one trailing newline. */
function render(vector: WireVector): string {
  const sorted = Object.fromEntries(
    Object.entries(vector).sort(([left], [right]) => (left < right ? -1 : 1)),
  );
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function sameJson(left: unknown, right: unknown): boolean {
  try {
    assert.deepEqual(left, right);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The authored cases: one list per payload kind. `satisfies` makes a new kind fail to compile
// until it has at least an entry here, so the corpus cannot quietly stop covering the union.
// ---------------------------------------------------------------------------

const AT = '2000-01-01T00:00:00.000Z';

interface AuthoredFrame {
  readonly name: string;
  readonly frame: Frame;
}

const session = (payload: SessionPayload, seq = 1): Frame => ({
  frame: 'session',
  sessionId: 'session-1',
  seq,
  at: AT,
  payload,
});

const control = (payload: ControlPayload): Frame => ({ frame: 'control', at: AT, payload });

const TRANSITION_READY: SessionTransition = {
  sessionId: 'agent-session-1',
  seq: 2,
  at: AT,
  from: 'spawning',
  to: 'ready',
  activity: null,
  entryId: null,
  cause: { kind: 'sdk-message', event: 'system/init', detail: 'the agent reported itself' },
  where: { cwd: '/work/repo', worktree: '/work/repo', branch: 'main', unknownReason: null },
  correlationId: 'correlation-1',
};

const TRANSITION_TOOL: SessionTransition = {
  sessionId: 'agent-session-1',
  seq: 3,
  at: AT,
  from: 'ready',
  to: 'working',
  activity: { kind: 'tool', name: 'Bash' },
  entryId: 'toolu_1',
  cause: { kind: 'hook', event: 'PreToolUse', detail: 'Bash' },
  where: { cwd: '/work/plain', worktree: null, branch: null, unknownReason: 'not-a-repository' },
  correlationId: null,
};

/**
 * A `session_new` refused before any process existed: the shape every open refusal takes on the
 * wire. This one is what a host that declared nothing answers to `session_new.full`'s `env`.
 */
const TRANSITION_OPEN_REFUSED: SessionTransition = {
  sessionId: null,
  seq: 1,
  at: AT,
  from: 'spawning',
  to: 'ended',
  activity: null,
  entryId: null,
  cause: {
    kind: 'refusal',
    event: 'env-key-refused',
    detail:
      "extraAllowedKeys names CI and extraEnv sets FLAG, which this host's operator has not declared " +
      'for a controller to set',
  },
  where: { cwd: '', worktree: null, branch: null, unknownReason: 'the session never had a workspace' },
  correlationId: 'session-1',
};

/** The ready transition, stating the session's control tier as its first `ready` does. */
const TRANSITION_READY_WITH_TIER: SessionTransition = {
  ...TRANSITION_READY,
  controlTier: { level: 'intercepted', degrades: [] },
};

/** A Codex thread's first `ready`: caused by the runtime's own notification, at tier none. */
const TRANSITION_READY_AGENT_EVENT: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'thread-1',
  cause: {
    kind: 'agent-event',
    event: 'codex:thread/started',
    detail: 'the thread reported itself on Codex 0.162.1',
  },
  controlTier: { level: 'none', degrades: [] },
};

/** A gated Codex thread's first `ready`: the residual tier, naming a degrade known at spawn. */
const TRANSITION_READY_RESIDUAL_TIER: SessionTransition = {
  ...TRANSITION_READY_AGENT_EVENT,
  controlTier: { level: 'intercepted-with-residual', degrades: ['gate-sandbox-absent'] },
};

/** A degrade the gate observed mid-turn: a same-state transition whose cause names it. */
const TRANSITION_CODEX_DEGRADE: SessionTransition = {
  ...TRANSITION_TOOL,
  sessionId: 'thread-1',
  seq: 4,
  from: 'working',
  to: 'working',
  activity: { kind: 'tool', name: 'web_search' },
  entryId: 'call-1',
  cause: {
    kind: 'refusal',
    event: 'gate-unhooked-call',
    detail: 'item call-1 (webSearch) ran without a decision: Codex runs no hook for it',
  },
};

/**
 * A Qwen Code session's first `ready`: caused by the answer to the host's `initialize`, at the residual
 * tier, naming the degrade known when it opened.
 */
const TRANSITION_READY_QWEN_CODE: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'qwen-session-1',
  cause: {
    kind: 'agent-event',
    event: 'qwen-code:initialize',
    detail: 'the CLI answered initialize',
  },
  controlTier: { level: 'intercepted-with-residual', degrades: ['gate-credential-in-shell'] },
};

/** A degrade a Qwen Code session meets once it runs: a same-state transition naming it. */
const qwenDegrade = (event: RefusalReason, detail: string): SessionTransition => ({
  ...TRANSITION_TOOL,
  sessionId: 'qwen-session-1',
  from: 'working',
  to: 'working',
  activity: null,
  entryId: null,
  cause: { kind: 'refusal', event, detail },
});

/**
 * A pi session's first `ready`: caused by the answer to the host's `get_state`, at the residual tier,
 * naming the code found at the open that this host did not load.
 */
const TRANSITION_READY_PI: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'pi-session-a',
  cause: {
    kind: 'agent-event',
    event: 'pi:get_state',
    detail: "pi's state was read, after this host's extension said hello and pi's commands were read",
  },
  controlTier: { level: 'intercepted-with-residual', degrades: ['gate-foreign-extension'] },
};

/** That code, named on the state lane once, before the first `ready`. */
const TRANSITION_PI_FOREIGN_EXTENSION: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'pi-session-a',
  seq: 1,
  to: 'spawning',
  cause: {
    kind: 'refusal',
    event: 'gate-foreign-extension',
    detail:
      'code this host did not load is in this pi session, outside its gate: the command example-command from /srv/example/extension.ts',
  },
};

/** Copilot's first ready: its open proven, at its tier, with a machine-wide policy hook known at the open. */
const TRANSITION_READY_COPILOT: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'copilot-session-a',
  cause: {
    kind: 'agent-event',
    event: 'copilot:session.start',
    detail:
      "the runtime's posture was read back, and a probe call reached this host through the pre-tool hook and the permission request",
  },
  controlTier: { level: 'intercepted-with-residual', degrades: ['gate-hook-foreign'] },
};

/** A Copilot session's gate naming a call that ran with no decision from this host, on the state lane. */
const TRANSITION_COPILOT_HOOK_MISSING: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'copilot-session-a',
  seq: 3,
  from: 'working',
  to: 'working',
  cause: {
    kind: 'refusal',
    event: 'gate-hook-missing',
    detail: 'Copilot ran call call_1 (view) with no decision from this host for it',
  },
};

/** opencode's first ready: its open proven, at its tier. */
const TRANSITION_READY_OPENCODE: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'ses_opencode_a',
  cause: {
    kind: 'agent-event',
    event: 'opencode:session.created',
    detail: "the new session's rules, agents, plugins, servers, configuration and models were read back",
  },
  controlTier: { level: 'intercepted-with-residual', degrades: [] },
};

/** An opencode session's gate naming a call the model's provider ran itself, on the state lane. */
const TRANSITION_OPENCODE_UNHOOKED: SessionTransition = {
  ...TRANSITION_READY,
  sessionId: 'ses_opencode_a',
  seq: 3,
  from: 'working',
  to: 'working',
  cause: {
    kind: 'refusal',
    event: 'gate-unhooked-call',
    detail:
      "the model's provider ran websearch itself; no permission request is raised for a call the runtime does not run",
  },
};

/** An open refused before any process existed, for one of the runtime and endpoint reasons. */
const openRefused = (event: RefusalReason, detail: string): SessionTransition => ({
  ...TRANSITION_OPEN_REFUSED,
  cause: { kind: 'refusal', event, detail },
});

const REFUSAL = { reason: 'bulk-delivery-failed', detail: 'the controller answered 503' };

/** A catalog with every member stated on one model and every nullable member null on the other. */
const AGENT: HostAgent = {
  claudeCodeVersion: '2.1.284',
  sdkVersion: '0.3.284',
  models: [
    {
      value: 'alias-1',
      resolvedModel: 'model-id-1',
      displayName: 'Model One',
      description: 'The first model',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: true,
      supportsAutoMode: false,
      supportsAdaptiveThinking: true,
    },
    {
      value: 'model-id-2',
      resolvedModel: null,
      displayName: 'Model Two',
      description: null,
      supportedEffortLevels: [],
      supportsFastMode: null,
      supportsAutoMode: null,
      supportsAdaptiveThinking: null,
    },
  ],
};

/** Claude's entry in the hello's runtimes list, over the catalog above. */
const CLAUDE_ENTRY: HostAgentEntry = {
  runtime: 'claude',
  version: AGENT.claudeCodeVersion,
  sdkVersion: AGENT.sdkVersion,
  models: AGENT.models,
  vocabularies: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinking: true,
  },
  controlTier: { level: 'intercepted', degrades: [] },
  available: true,
  unavailableReason: null,
};

/** Codex's entry: no SDK, its own efforts (`none` among them), and the control tier its hello states. */
const CODEX_ENTRY: HostAgentEntry = {
  runtime: 'codex',
  version: '0.162.1',
  sdkVersion: null,
  models: [
    {
      value: 'example-codex-model',
      resolvedModel: null,
      displayName: 'Example Codex Model',
      description: 'A model the app-server lists',
      supportedEffortLevels: ['low', 'medium', 'high', 'none'],
      supportsFastMode: null,
      supportsAutoMode: null,
      supportsAdaptiveThinking: null,
    },
  ],
  vocabularies: {
    permissionModes: ['default', 'dontAsk', 'bypassPermissions'],
    efforts: ['low', 'medium', 'high', 'none'],
    thinking: true,
  },
  controlTier: CONTROL_TIERS[CODEX_RUNTIME],
  available: true,
  unavailableReason: null,
};

/** A configured runtime that cannot run now: every nullable member null, the reason stated. */
const UNAVAILABLE_ENTRY: HostAgentEntry = {
  runtime: 'example-runtime',
  version: '1.0.0',
  sdkVersion: null,
  models: [],
  vocabularies: { permissionModes: [], efforts: [], thinking: false },
  controlTier: { level: 'intercepted-with-residual', degrades: ['example-degrade'] },
  available: false,
  unavailableReason: 'the binary is not on the path',
};

// The fact layer: one fact per kind, every member stated, the nullable ones null where a second
// variant shows it.

/** One endpoint as a hello lists it: name, wire API, runtimes, and its models with the alias ids. */
const ENDPOINT: HostEndpoint = {
  name: 'example-endpoint',
  wireApi: 'anthropic-messages',
  runtimes: ['claude'],
  models: ['example-model[1m]', 'example-model', 'opus', 'sonnet', 'haiku'],
};

const FACT_SESSION_HANDLE: SessionHandleFact = {
  kind: 'session_handle',
  runtime: 'claude',
  handle: 'agent-session-1',
};

const FACT_AGENT_RECEIPT: AgentReceiptFact = {
  kind: 'agent_receipt',
  runtime: 'claude',
  runtimeVersion: '2.1.284',
  model: 'model-id-1[1m]',
  permissionMode: 'bypassPermissions',
  effort: 'high',
  skills: ['skill-one', 'plugin-one:skill-two'],
  plugins: [
    { name: 'plugin-one', version: '1.0.0', path: '/plugins/one' },
    { name: 'plugin-two', version: null, path: null },
  ],
  pluginErrors: [
    { plugin: 'plugin-three', type: 'path-not-found', message: 'no such directory', path: null },
  ],
  mcpServers: [{ name: 'docs', status: 'connected' }],
  source: 'runtime',
};

const FACT_TURN_RECORD: TurnRecordFact = {
  kind: 'turn_record',
  runtime: 'claude',
  totals: {
    cost: 1.234567,
    currency: 'USD',
    costBasis: 'guessed',
    byModel: [
      {
        model: 'model-id-1[1m]',
        canonicalModel: 'model-id-1',
        provider: 'firstParty',
        inputTokens: 28,
        outputTokens: 33957,
        cacheReadTokens: 1435200,
        cacheWriteTokens: 133244,
        reasoningTokens: 812,
        cost: 1.2,
        costBasis: 'list',
        contextWindow: 1000000,
      },
      {
        model: 'model-id-2',
        canonicalModel: null,
        provider: null,
        inputTokens: 9,
        outputTokens: 40,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: null,
        cost: 0.034567,
        costBasis: 'guessed',
        contextWindow: null,
      },
    ],
  },
  turn: {
    cost: null,
    currency: null,
    costBasis: 'unreported',
    byModel: [
      {
        model: 'model-id-1[1m]',
        canonicalModel: null,
        provider: null,
        inputTokens: 2,
        outputTokens: 1743,
        cacheReadTokens: 132488,
        cacheWriteTokens: 756,
        reasoningTokens: null,
        cost: null,
        costBasis: 'unreported',
        contextWindow: null,
      },
    ],
  },
  turnScope: 'turn',
  numTurns: 3,
  durationMs: 41250,
  sourceSessionId: 'agent-session-1',
};

const FACT_USAGE_SAMPLE: UsageSampleFact = {
  kind: 'usage_sample',
  runtime: 'claude',
  model: 'model-id-1',
  contextTokens: 133246,
  contextWindow: 1000000,
  cacheTtl: '1h',
  mainThread: true,
};

const FACT_TASKS: TasksFact = {
  kind: 'tasks',
  runtime: 'claude',
  running: [
    { taskId: 'task-1', type: 'local_bash', description: 'run the suite' },
    { taskId: 'task-2', type: 'local_agent', description: null },
  ],
};

/** A tasks fact whose entries state every member protocol 20 adds. */
const FACT_TASKS_REPORTED: TasksFact = {
  kind: 'tasks',
  runtime: 'claude',
  running: [
    {
      taskId: 'agent-1',
      type: 'local_agent',
      description: 'map the store',
      toolUseId: 'toolu_task',
      summary: 'reading the store',
      usage: { tokens: 1200, toolUses: 3, durationMs: 4500 },
    },
  ],
  settled: [
    {
      taskId: 'bash-1',
      type: 'local_bash',
      status: 'completed',
      toolUseId: 'toolu_bash',
      summary: 'the suite passed',
      usage: { tokens: 0, toolUses: 0, durationMs: 61000 },
      outputFile: '/tmp/tasks/bash-1.output',
    },
  ],
};

/** A character outside the Basic Multilingual Plane: one code point, two UTF-16 code units. */
const NON_BMP = '\u{20000}';

const FACT_COMPACTION: CompactionFact = {
  kind: 'compaction',
  runtime: 'claude',
  status: 'ended',
  trigger: 'auto',
  tokensBefore: 180000,
  tokensAfter: 21000,
};

/** One item of each kind, every member stated, the way each runtime's fill writes it. */
const ITEM_TURN: AgentItem = {
  kind: 'turn',
  itemId: 'turn-1:completed',
  turnId: 'turn-1',
  status: 'failed',
  detail: 'quota (usageLimitExceeded)',
  truncated: false,
};

const ITEM_USER_TEXT: AgentItem = {
  kind: 'user_text',
  itemId: 'handle-1:prompt:1',
  turnId: null,
  text: 'List the files.',
  truncated: false,
};

const ITEM_AGENT_TEXT: AgentItem = {
  kind: 'agent_text',
  itemId: 'item-2',
  turnId: 'turn-1',
  text: 'Two files.',
  final: true,
  truncated: false,
};

const ITEM_THINKING: AgentItem = {
  kind: 'thinking',
  itemId: 'item-3',
  turnId: 'turn-1',
  text: 'The listing first.',
  summary: true,
  truncated: false,
};

const ITEM_TOOL_CALL: AgentItem = {
  kind: 'tool_call',
  itemId: 'call-1',
  turnId: 'turn-1',
  toolUseId: 'call-1',
  toolName: 'Bash',
  toolKind: 'shell',
  input: { command: 'ls', cwd: '/work/repo' },
  truncated: false,
};

const ITEM_TOOL_RESULT: AgentItem = {
  kind: 'tool_result',
  itemId: 'call-1:result',
  turnId: 'turn-1',
  toolUseId: 'call-1',
  status: 'completed',
  output: 'a.ts\nb.ts',
  exitCode: 0,
  durationMs: 31,
  changes: [{ path: '/work/repo/b.ts', change: 'update', movePath: '/work/repo/c.ts', diff: '@@ -1 +1 @@' }],
  truncated: false,
};

const ITEM_PLAN: AgentItem = {
  kind: 'plan',
  itemId: 'turn-1:plan:1',
  turnId: 'turn-1',
  text: '- [completed] read\n- [inProgress] write',
  truncated: false,
};

const ITEM_NOTICE: AgentItem = {
  kind: 'notice',
  itemId: 'turn-1:error:1',
  turnId: 'turn-1',
  level: 'warning',
  text: 'slow (serverOverloaded)',
  truncated: true,
};

/** Qwen Code's entry: no SDK, no catalog (its models are its endpoints'), and its own vocabularies. */
const QWEN_CODE_ENTRY: HostAgentEntry = {
  runtime: 'qwen-code',
  version: '0.25.1',
  sdkVersion: null,
  models: [],
  vocabularies: {
    permissionModes: ['bypassPermissions', 'default', 'plan'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinking: false,
  },
  controlTier: { level: 'intercepted-with-residual', degrades: [] },
  available: true,
  unavailableReason: null,
};

/** pi's entry: no SDK, its models as `provider/id`, no permission mode, its thinking ladder as efforts. */
const PI_ENTRY: HostAgentEntry = {
  runtime: 'pi',
  version: '1.2.0',
  sdkVersion: null,
  models: [
    {
      value: 'example-provider/example-model',
      resolvedModel: null,
      displayName: 'Example Model',
      description: null,
      supportedEffortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: null,
      supportsAutoMode: null,
      supportsAdaptiveThinking: null,
    },
  ],
  vocabularies: {
    permissionModes: [],
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    thinking: true,
  },
  controlTier: { level: 'intercepted', degrades: [] },
  available: true,
  unavailableReason: null,
};

const AGENT_SKILLS: HostAgentSkills[] = [
  { runtime: 'claude', naming: 'namespaced', delivery: 'per-session' },
  { runtime: 'codex', naming: 'namespaced', delivery: 'per-process' },
];

const AUTHORED = {
  session_update: [
    { name: 'session_update.state-transition', frame: session(stateTransitionUpdate(TRANSITION_READY)) },
    {
      name: 'session_update.state-transition-with-activity',
      frame: session(stateTransitionUpdate(TRANSITION_TOOL), 2),
    },
    {
      name: 'session_update.agent-message',
      frame: session(
        agentMessageUpdate({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 }, AT),
      ),
    },
    {
      name: 'session_update.wire-refusal',
      frame: session(wireRefusalUpdate({ reason: 'seq-gap', detail: 'expected 4, received 6' }, 4, 6)),
    },
    { name: 'session_update.open-refused', frame: session(stateTransitionUpdate(TRANSITION_OPEN_REFUSED)) },
    {
      name: 'session_update.agent-message-with-runtime',
      frame: session(
        agentMessageUpdate({ type: 'turn.completed', usage: { input_tokens: 3 } }, AT, 'example-runtime'),
      ),
    },
    {
      name: 'session_update.agent-facts-session-handle',
      frame: session(agentFactsUpdate(FACT_SESSION_HANDLE, 'message-uuid-1', AT)),
    },
    {
      name: 'session_update.agent-facts-agent-receipt',
      frame: session(agentFactsUpdate(FACT_AGENT_RECEIPT, 'message-uuid-1', AT)),
    },
    {
      name: 'session_update.agent-facts-turn-record',
      frame: session(agentFactsUpdate(FACT_TURN_RECORD, 'message-uuid-2', AT)),
    },
    {
      name: 'session_update.agent-facts-turn-record-totals-only',
      frame: session(
        agentFactsUpdate({ ...FACT_TURN_RECORD, turn: null, turnScope: null }, 'message-uuid-2', AT),
      ),
    },
    {
      name: 'session_update.agent-facts-usage-sample',
      frame: session(agentFactsUpdate(FACT_USAGE_SAMPLE, 'message-uuid-3', AT)),
    },
    {
      name: 'session_update.agent-facts-tasks',
      frame: session(agentFactsUpdate(FACT_TASKS, 'message-uuid-4', AT)),
    },
    {
      name: 'session_update.agent-facts-compaction',
      frame: session(agentFactsUpdate(FACT_COMPACTION, null, AT)),
    },
    // The member protocol 20 adds to an ended compaction: how it came out.
    {
      name: 'session_update.agent-facts-compaction-failed',
      frame: session(
        agentFactsUpdate(
          {
            kind: 'compaction',
            runtime: 'claude',
            status: 'ended',
            trigger: null,
            tokensBefore: null,
            tokensAfter: null,
            outcome: 'failed',
          },
          null,
          AT,
        ),
      ),
    },
    // The members protocol 16 adds to facts, each stated.
    {
      name: 'session_update.agent-facts-agent-receipt-effort-reported',
      frame: session(
        agentFactsUpdate(
          { ...FACT_AGENT_RECEIPT, effort: null, effortReported: false },
          'message-uuid-1',
          AT,
        ),
      ),
    },
    {
      name: 'session_update.agent-facts-usage-sample-cache-read',
      frame: session(
        agentFactsUpdate({ ...FACT_USAGE_SAMPLE, cacheReadTokens: 132488 }, 'message-uuid-3', AT),
      ),
    },
    {
      name: 'session_update.agent-facts-tasks-settled',
      frame: session(
        agentFactsUpdate(
          { ...FACT_TASKS, settled: [{ taskId: 'agent-2', type: 'local_agent', status: 'failed' }] },
          'message-uuid-4',
          AT,
        ),
      ),
    },
    // Protocol 22: a task a resumed process closed, with the runtime's word for why. Its twin above names none.
    {
      name: 'session_update.agent-facts-tasks-settled-reason',
      frame: session(
        agentFactsUpdate(
          {
            ...FACT_TASKS,
            settled: [
              {
                taskId: 'shell-2',
                type: 'local_bash',
                status: 'stopped',
                usage: { durationMs: 4500 },
                reason: 'unfinished_at_resume',
              },
            ],
          },
          'message-uuid-4',
          AT,
        ),
      ),
    },
    // The conversation item stream: one item of each kind.
    { name: 'session_update.agent-item-turn', frame: session(agentItemUpdate('codex', ITEM_TURN, AT)) },
    {
      name: 'session_update.agent-item-user-text',
      frame: session(agentItemUpdate('claude', ITEM_USER_TEXT, AT)),
    },
    {
      name: 'session_update.agent-item-agent-text',
      frame: session(agentItemUpdate('codex', ITEM_AGENT_TEXT, AT)),
    },
    // Protocol 22: a reply that broke off before it was finished.
    {
      name: 'session_update.agent-item-agent-text-aborted',
      frame: session(agentItemUpdate('claude', { ...ITEM_AGENT_TEXT, final: null, aborted: true }, AT)),
    },
    {
      name: 'session_update.agent-item-thinking',
      frame: session(agentItemUpdate('codex', ITEM_THINKING, AT)),
    },
    {
      name: 'session_update.agent-item-tool-call',
      frame: session(agentItemUpdate('codex', ITEM_TOOL_CALL, AT)),
    },
    {
      name: 'session_update.agent-item-tool-result',
      frame: session(agentItemUpdate('codex', ITEM_TOOL_RESULT, AT)),
    },
    { name: 'session_update.agent-item-plan', frame: session(agentItemUpdate('codex', ITEM_PLAN, AT)) },
    { name: 'session_update.agent-item-notice', frame: session(agentItemUpdate('codex', ITEM_NOTICE, AT)) },
    // The members protocol 20 adds: an item naming the call that spawned the agent whose turn it is from,
    // and the tasks entries' reports, each stated.
    {
      name: 'session_update.agent-item-parent',
      frame: session(agentItemUpdate('claude', { ...ITEM_AGENT_TEXT, parentId: 'toolu_task' }, AT)),
    },
    {
      name: 'session_update.agent-facts-tasks-reported',
      frame: session(agentFactsUpdate(FACT_TASKS_REPORTED, 'message-uuid-4', AT)),
    },
    // A summary at the bound made of characters outside the BMP: 1000 code points, 2000 UTF-16 code units.
    // It decodes, so the codec's bound counts code points; its twin one past the bound is refused.
    {
      name: 'session_update.agent-facts-tasks-summary-non-bmp-at-bound',
      frame: session(
        agentFactsUpdate(
          {
            kind: 'tasks',
            runtime: 'claude',
            running: [
              {
                taskId: 'agent-1',
                type: 'local_agent',
                description: null,
                summary: NON_BMP.repeat(MAX_FACT_TEXT_LENGTH),
              },
            ],
          },
          null,
          AT,
        ),
      ),
    },
    {
      name: 'session_update.state-transition-control-tier',
      frame: session(stateTransitionUpdate(TRANSITION_READY_WITH_TIER)),
    },
    // The open refusals for a session's runtime and endpoint. Each is the shape a controller reads; a
    // vector is not a raise.
    {
      name: 'session_update.open-refused-runtime-unavailable',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'runtime-unavailable',
            'runtime is "example-runtime"; this host spawns sessions on claude only, the one runtime its hello lists in agents',
          ),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-request-key-unsupported',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'request-key-unsupported',
            'the named runtime does not honour the request key systemPrompt',
          ),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-endpoint-unknown',
      frame: session(
        stateTransitionUpdate(
          openRefused('endpoint-unknown', 'endpoint "example-endpoint" is not one this host declares'),
        ),
      ),
    },
    // Protocol 19: a further repository this host does not serve, refused before anything is claimed.
    {
      name: 'session_update.open-refused-repository-unknown',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'repository-unknown',
            'session_new.additionalRepositories names docs, which this host does not serve; beside its home one it serves tools',
          ),
        ),
      ),
    },
    // Protocol 19: a session with its own worktree of a further repository reports it where it reports
    // its own.
    {
      name: 'session_update.state-transition-repositories',
      frame: session(
        stateTransitionUpdate({
          ...TRANSITION_READY,
          where: {
            ...TRANSITION_READY.where,
            repositories: [
              {
                repository: 'tools',
                worktree: '/work/.repositories/tools/effort-1',
                branch: 'tools/effort-1',
              },
            ],
          },
        }),
      ),
    },
    {
      name: 'session_update.open-refused-endpoint-incompatible',
      frame: session(
        stateTransitionUpdate(
          openRefused('endpoint-incompatible', 'endpoint "example-endpoint" does not carry runtime claude'),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-model-endpoint-mismatch',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'model-endpoint-mismatch',
            'model claude-example named for endpoint "example-endpoint", which is not marked as Anthropic\'s own route',
          ),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-settings-route-refused',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'settings-route-refused',
            "/work/repo/.claude/settings.json (the project tier) names ANTHROPIC_BASE_URL in its env, beneath this host's floor",
          ),
        ),
      ),
    },
    // Codex: an open refused because the binary is not the pinned release, naming the path, the
    // version found and the version pinned; and one naming a member that is Claude's alone.
    {
      name: 'session_update.open-refused-codex-unavailable',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'runtime-unavailable',
            'runtime codex is listed unavailable: the Codex binary /opt/codex/bin/codex is Codex 0.163.0; ' +
              'this host is pinned to Codex 0.162.1',
          ),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-codex-request-key',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'request-key-unsupported',
            "settingSources: Claude's settings tiers, which runtime codex does not load",
          ),
        ),
      ),
    },
    {
      name: 'session_update.state-transition-agent-event',
      frame: session(stateTransitionUpdate(TRANSITION_READY_AGENT_EVENT)),
    },
    // The gated Codex: the residual tier on its first ready, a degrade on the state lane, and the open
    // refused when its hook cannot be made active.
    {
      name: 'session_update.state-transition-codex-residual-tier',
      frame: session(stateTransitionUpdate(TRANSITION_READY_RESIDUAL_TIER)),
    },
    {
      name: 'session_update.state-transition-codex-degrade',
      frame: session(stateTransitionUpdate(TRANSITION_CODEX_DEGRADE)),
    },
    {
      name: 'session_update.open-refused-codex-hook-not-active',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'codex-hook-not-active',
            "periscope's hook at /home/runner/.codex/hooks.json is untrusted, not trusted and enabled",
          ),
        ),
      ),
    },
    {
      name: 'session_update.agent-message-codex',
      frame: session(
        agentMessageUpdate(
          { method: 'thread/started', params: { thread: { id: 'thread-1', cliVersion: '0.162.1' } } },
          AT,
          'codex',
        ),
      ),
    },
    // Qwen Code: its first ready at the residual tier with the degrade known at open, the two it can
    // meet once it runs, the open refused when its ask rules cannot be read back, and a native message.
    {
      name: 'session_update.state-transition-qwen-code-ready',
      frame: session(stateTransitionUpdate(TRANSITION_READY_QWEN_CODE)),
    },
    {
      name: 'session_update.state-transition-qwen-code-tool-unruled',
      frame: session(
        stateTransitionUpdate(
          qwenDegrade(
            'gate-tool-unruled',
            'Qwen Code lists the tool example_tool, which no ask rule names, so a call to it the CLI allows by default runs without asking this host',
          ),
        ),
      ),
    },
    {
      name: 'session_update.state-transition-qwen-code-mode-widened',
      frame: session(
        stateTransitionUpdate(
          qwenDegrade(
            'gate-mode-widened',
            'Qwen Code reports permission mode yolo, which approves calls itself',
          ),
        ),
      ),
    },
    {
      name: 'session_update.open-refused-qwen-code-ask-rules-not-active',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'qwen-ask-rules-not-active',
            '/srv/periscope/qwen/sessions/example/system-settings.json has no ask rule for 1 name(s): read_file',
          ),
        ),
      ),
    },
    {
      name: 'session_update.agent-message-qwen-code',
      frame: session(
        agentMessageUpdate(
          { type: 'system', subtype: 'init', session_id: 'qwen-session-1', qwen_code_version: '0.25.1' },
          AT,
          'qwen-code',
        ),
      ),
    },
    // pi: its first ready at the residual tier with the degrade known at open, that degrade named, the
    // open refused when its extension does not say hello, and a native event.
    {
      name: 'session_update.state-transition-pi-ready',
      frame: session(stateTransitionUpdate(TRANSITION_READY_PI)),
    },
    {
      name: 'session_update.state-transition-pi-foreign-extension',
      frame: session(stateTransitionUpdate(TRANSITION_PI_FOREIGN_EXTENSION)),
    },
    {
      name: 'session_update.open-refused-pi-extension-not-active',
      frame: session(
        stateTransitionUpdate(
          openRefused(
            'pi-extension-not-active',
            "this host's extension did not say hello over its channel within 30000ms, so pi may be running with no gate",
          ),
        ),
      ),
    },
    // Copilot: its first ready at its tier with the degrade known at open, a degrade its gate names, the
    // open refused when the runtime is not in the posture this host started it in, and a native event.
    {
      name: 'session_update.state-transition-copilot-ready',
      frame: session(stateTransitionUpdate(TRANSITION_READY_COPILOT)),
    },
    {
      name: 'session_update.state-transition-copilot-hook-missing',
      frame: session(stateTransitionUpdate(TRANSITION_COPILOT_HOOK_MISSING)),
    },
    {
      name: 'session_update.open-refused-copilot-gate-not-active',
      frame: session(
        stateTransitionUpdate(
          openRefused('copilot-gate-not-active', "the runtime's permission mode is allow-all, not manual"),
        ),
      ),
    },
    {
      name: 'session_update.agent-message-copilot',
      frame: session(
        agentMessageUpdate(
          {
            id: 'event-1',
            parentId: null,
            timestamp: '2000-01-01T00:00:00.000Z',
            type: 'tool.execution_start',
            data: { toolCallId: 'call_1', toolName: 'view', arguments: { path: 'README.md' } },
          },
          AT,
          'copilot',
        ),
      ),
    },
    // opencode: its first ready at its tier, a degrade its gate names, the open refused when the server is
    // not in the posture this host created it in, and a native event.
    {
      name: 'session_update.state-transition-opencode-ready',
      frame: session(stateTransitionUpdate(TRANSITION_READY_OPENCODE)),
    },
    {
      name: 'session_update.state-transition-opencode-unhooked-call',
      frame: session(stateTransitionUpdate(TRANSITION_OPENCODE_UNHOOKED)),
    },
    {
      name: 'session_update.open-refused-opencode-gate-not-active',
      frame: session(
        stateTransitionUpdate(
          openRefused('opencode-gate-not-active', 'the server holds saved approvals: shell git *'),
        ),
      ),
    },
    {
      name: 'session_update.agent-message-opencode',
      frame: session(
        agentMessageUpdate(
          {
            id: 'evt_1',
            type: 'session.tool.called',
            data: { sessionID: 'ses_opencode_a', id: 'call_1', input: { path: 'README.md' } },
          },
          AT,
          'opencode',
        ),
      ),
    },
    {
      name: 'session_update.agent-message-pi',
      frame: session(
        agentMessageUpdate(
          {
            type: 'tool_execution_start',
            toolCallId: 'call_1',
            toolName: 'bash',
            args: { command: 'git status' },
          },
          AT,
          'pi',
        ),
      ),
    },
  ],
  session_delta: [
    {
      name: 'session_delta.agent-message',
      frame: session(
        agentMessageDelta({ type: 'stream_event', event: { type: 'content_block_delta', index: 0 } }, AT),
      ),
    },
    {
      name: 'session_delta.agent-fragment',
      frame: session(agentFragmentDelta('claude', 'text', 'Hel', null)),
    },
    {
      name: 'session_delta.agent-fragment-subagent-tool-input',
      frame: session(agentFragmentDelta('claude', 'tool_input', '{"command":"ls', 'toolu_1')),
    },
    {
      name: 'session_delta.agent-message-codex',
      frame: session(
        agentMessageDelta(
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hel' },
          },
          AT,
          'codex',
        ),
      ),
    },
    {
      name: 'session_delta.agent-message-qwen-code',
      frame: session(
        agentMessageDelta(
          {
            type: 'stream_event',
            session_id: 'qwen-session-1',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
          },
          AT,
          'qwen-code',
        ),
      ),
    },
    {
      name: 'session_delta.agent-fragment-qwen-code',
      frame: session(agentFragmentDelta('qwen-code', 'text', 'Hel', null)),
    },
    {
      name: 'session_delta.agent-message-pi',
      frame: session(
        agentMessageDelta(
          {
            type: 'message_update',
            message: { role: 'assistant', content: [] },
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hel' },
          },
          AT,
          'pi',
        ),
      ),
    },
    {
      name: 'session_delta.agent-fragment-pi',
      frame: session(agentFragmentDelta('pi', 'text', 'Hel', null)),
    },
  ],
  session_new: [
    {
      name: 'session_new.full',
      frame: session(
        sessionNew('/work/repo', {
          workspaceKey: 'workspace-1',
          correlationId: 'correlation-1',
          request: sessionNewRequest({
            resume: 'agent-session-0',
            fork: true,
            settingSources: ['project'],
            plugins: [{ type: 'local', path: '/plugins/one', skipMcpDiscovery: false }],
            mcpServers: { docs: { type: 'stdio', command: 'docs-server', args: [] } },
            strictMcpConfig: true,
            includePartialMessages: false,
            thinking: { type: 'adaptive', display: 'summarized' },
            forwardSubagentText: true,
            env: { extraAllowedKeys: ['CI'], extraDeniedKeys: ['SECRET'], extraEnv: { FLAG: '1' } },
            model: 'model-id',
            systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Answer briefly.' },
            effort: 'high',
            permissionMode: 'default',
          }),
          gate: { decisionTimeoutMs: 30_000, holdAfterMs: 5_000, matcherTimeoutSeconds: 60 },
        }),
      ),
    },
    { name: 'session_new.minimal', frame: session(sessionNew(null)) },
    // Protocol 19: a session's own worktree of a further repository, at its workspace key. The twin
    // above names none, and its bytes are version 18's.
    {
      name: 'session_new.additional-repositories',
      frame: session(sessionNew(null, { workspaceKey: 'effort-1', additionalRepositories: ['tools'] })),
    },
    {
      name: 'session_new.runtime',
      frame: session(sessionNew('/work/repo', { request: sessionNewRequest({ runtime: 'claude' }) })),
    },
    {
      name: 'session_new.endpoint',
      frame: session(
        sessionNew('/work/repo', {
          request: sessionNewRequest({ endpoint: 'example-endpoint', model: 'opus' }),
        }),
      ),
    },
    {
      name: 'session_new.codex-runtime-default-prompt',
      frame: session(
        sessionNew('/work/repo', {
          request: sessionNewRequest({
            runtime: 'codex',
            effort: 'none',
            systemPrompt: { type: 'preset', preset: 'runtime-default', append: 'Answer briefly.' },
          }),
        }),
      ),
    },
    // Protocol 22: how large the conversation may grow before the agent compacts it.
    {
      name: 'session_new.auto-compact-window',
      frame: session(
        sessionNew('/work/repo', {
          request: sessionNewRequest({ model: 'model-id', autoCompactWindow: 1_000_000 }),
        }),
      ),
    },
    {
      name: 'session_new.request-all-null',
      frame: session(
        sessionNew('/work/repo', {
          request: sessionNewRequest(),
          gate: { decisionTimeoutMs: null, holdAfterMs: null, matcherTimeoutSeconds: null },
        }),
      ),
    },
  ],
  session_prompt: [
    { name: 'session_prompt.text', frame: session({ kind: 'session_prompt', text: 'list the open files' }) },
    { name: 'session_prompt.empty', frame: session({ kind: 'session_prompt', text: '' }) },
    {
      name: 'session_prompt.multibyte',
      frame: session({ kind: 'session_prompt', text: 'caf\u00e9 \u00fcber' }),
    },
  ],
  session_cancel: [{ name: 'session_cancel.bare', frame: session({ kind: 'session_cancel' }) }],
  session_end: [{ name: 'session_end.bare', frame: session({ kind: 'session_end' }) }],
  session_configure: [
    {
      name: 'session_configure.full',
      frame: session({
        kind: 'session_configure',
        model: 'model-id',
        permissionMode: 'plan',
        thinking: { type: 'adaptive' },
        effort: 'high',
      }),
    },
    {
      name: 'session_configure.minimal',
      frame: session({ kind: 'session_configure', model: null, permissionMode: null, thinking: null }),
    },
  ],
  bulk_request: [
    {
      name: 'bulk_request.full',
      frame: session({
        kind: 'bulk_request',
        deliveryId: 'delivery-1',
        what: 'claude-transcript:slug/agent-session-1',
        fromOffset: 4096,
        postUrl: 'https://controller.example/bulk/delivery-1',
      }),
    },
  ],
  bulk_delivered: [
    {
      name: 'bulk_delivered.full',
      frame: session(bulkDelivered('delivery-1', 512, { sizeBytes: 4608, mtimeMs: 1_700_000_000_000 })),
    },
    { name: 'bulk_delivered.minimal', frame: session(bulkDelivered('delivery-1', 0)) },
  ],
  bulk_failed: [
    {
      name: 'bulk_failed.declared-reason',
      frame: session({ kind: 'bulk_failed', deliveryId: 'delivery-1', refusal: REFUSAL }),
    },
    {
      name: 'bulk_failed.transcripts-not-served',
      frame: session({
        kind: 'bulk_failed',
        deliveryId: 'delivery-2',
        refusal: {
          reason: 'transcripts-not-served',
          detail: 'this host does not look for, read or keep the agent transcript files',
        },
      }),
    },
  ],
  session_list: [{ name: 'session_list.request', frame: session(sessionList('request-1')) }],
  session_list_result: [
    {
      name: 'session_list_result.full',
      frame: session(
        sessionListResult(
          'request-1',
          [
            {
              sessionKey: 'session-1',
              sessionId: 'agent-session-1',
              state: 'working',
              cwd: '/work/repo',
              startedAt: AT,
            },
            { sessionKey: 'session-2', sessionId: null, state: 'spawning', cwd: null, startedAt: null },
          ],
          { liveCount: 1, provisioningCount: 1 },
        ),
      ),
    },
    {
      name: 'session_list_result.empty',
      frame: session(sessionListResult('request-1', [], { liveCount: 0, provisioningCount: 0 })),
    },
  ],
  transcript_list: [
    { name: 'transcript_list.from-start', frame: session(transcriptList('request-2')) },
    { name: 'transcript_list.paged', frame: session(transcriptList('request-2', 100)) },
  ],
  transcript_list_result: [
    {
      name: 'transcript_list_result.full',
      frame: session(
        transcriptListResult(
          'request-2',
          [
            {
              projectSlug: 'C--work-repo',
              sessionId: 'agent-session-1',
              sizeBytes: 4608,
              mtimeMs: 1_700_000_000_000,
              cwd: 'C:/work/repo',
            },
          ],
          { totalCount: 370, nextIndex: 100 },
        ),
      ),
    },
    {
      name: 'transcript_list_result.last-page',
      frame: session(
        transcriptListResult(
          'request-2',
          [
            {
              projectSlug: 'C--work-repo',
              sessionId: 'agent-session-2',
              sizeBytes: 12,
              mtimeMs: 1_700_000_000_000,
              cwd: null,
            },
          ],
          { totalCount: 1 },
        ),
      ),
    },
  ],
  transcript_tail: [
    {
      name: 'transcript_tail.with-needle',
      frame: session(transcriptTail('request-3', 'C--work-repo', 'agent-session-1', 4096, 'the needle')),
    },
    {
      name: 'transcript_tail.any-user-entry',
      frame: session(transcriptTail('request-3', 'C--work-repo', 'agent-session-1', 0)),
    },
  ],
  transcript_tail_result: [
    {
      name: 'transcript_tail_result.found',
      frame: session(
        transcriptTailResult('request-3', {
          found: true,
          absent: false,
          newOffset: 8192,
          sizeBytes: 8192,
          mtimeMs: 1_700_000_000_000,
        }),
      ),
    },
    {
      name: 'transcript_tail_result.absent',
      frame: session(transcriptTailResult('request-3', { found: false, absent: true, newOffset: 0 })),
    },
  ],
  transcript_failed: [
    {
      name: 'transcript_failed.declared-reason',
      frame: session(
        transcriptFailed('request-4', {
          reason: 'transcript-path-escape',
          detail: 'refused by the allowlist',
        }),
      ),
    },
    {
      name: 'transcript_failed.transcripts-not-served',
      frame: session(
        transcriptFailed('request-4', {
          reason: 'transcripts-not-served',
          detail: 'this host does not look for, read or keep the agent transcript files',
        }),
      ),
    },
  ],
  answer_refused: [
    {
      name: 'answer_refused.frame-too-large',
      frame: session(
        answerRefused('request-4', {
          reason: 'frame-too-large',
          detail: 'the answer was 70000 bytes, over the 65536 limit',
        }),
      ),
    },
  ],
  workspace_release: [
    { name: 'workspace_release.request', frame: session(workspaceRelease('request-5', 'workspace-1')) },
    // Protocol 19: the worktree is of a further repository; the twin above names none, and is version 18's.
    {
      name: 'workspace_release.repository',
      frame: session(workspaceRelease('request-5', 'effort-1', { repository: 'tools' })),
    },
    {
      name: 'workspace_release.by-path-delete-branch',
      frame: session(
        workspaceRelease('request-5', { path: 'C:/work/workspace-1' }, { deleteBranch: true, force: true }),
      ),
    },
  ],
  workspace_release_result: [
    {
      name: 'workspace_release_result.released',
      frame: session(
        workspaceReleaseResult('request-5', {
          workspaceKey: 'workspace-1',
          path: 'C:/work/workspace-1',
          directoryRemoved: true,
          branchDeleted: true,
        }),
      ),
    },
    {
      name: 'workspace_release_result.refused',
      frame: session(
        workspaceReleaseResult('request-5', {
          workspaceKey: 'workspace-1',
          refusal: { reason: 'workspace-release-failed', detail: 'still backing a live session' },
        }),
      ),
    },
    {
      name: 'workspace_release_result.partial',
      frame: session(
        workspaceReleaseResult('request-5', {
          workspaceKey: 'workspace-1',
          path: 'C:/work/workspace-1',
          directoryRemoved: true,
          branchDeleted: false,
          refusal: {
            reason: 'workspace-release-failed',
            detail: 'removed the worktree but could not delete the branch',
          },
        }),
      ),
    },
  ],
  workspace_release_bulk: [
    {
      name: 'workspace_release_bulk.two-entries',
      frame: session(
        workspaceReleaseBulk('request-8', [
          { workspaceKey: 'workspace-1', path: null, deleteBranch: true, force: false },
          { workspaceKey: null, path: 'C:/work/workspace-2', deleteBranch: false, force: false },
        ]),
      ),
    },
  ],
  workspace_release_bulk_result: [
    {
      name: 'workspace_release_bulk_result.mixed',
      frame: session(
        workspaceReleaseBulkResult('request-8', [
          workspaceReleaseEntryResult({
            workspaceKey: 'workspace-1',
            path: 'C:/work/workspace-1',
            directoryRemoved: true,
            branchDeleted: true,
          }),
          workspaceReleaseEntryResult({
            workspaceKey: 'workspace-2',
            path: 'C:/work/workspace-2',
            refusal: { reason: 'branch-not-merged', detail: 'not merged into main' },
          }),
        ]),
      ),
    },
  ],
  host_configure: [
    {
      name: 'host_configure.set-and-remove',
      frame: session(
        hostConfigure('request-6', [
          { key: 'PERISCOPE_BRANCH_SCHEME', value: '{repo}/{key}' },
          { key: 'PERISCOPE_AGENT_HOME', value: null },
        ]),
      ),
    },
  ],
  host_configure_result: [
    {
      name: 'host_configure_result.applied',
      frame: session(
        hostConfigureResult(
          'request-6',
          {
            repositoryRoot: '/srv/repo',
            workspaceRoot: '/srv/repo-workspaces',
            branchScheme: '{repo}/{key}',
            transcriptsRoot: '/home/agent/.claude/projects',
            controllerUrl: 'wss://controller.example/periscope/link',
            decisionUrl: 'https://controller.example/periscope/decision',
            agentHome: '/home/agent/.claude',
            plugins: [{ name: 'loop', version: '0.1.0', path: '/srv/plugins/loop' }],
          },
          ['PERISCOPE_REPOSITORY_ROOT'],
          undefined,
          ['PERISCOPE_CONTROLLER_URL'],
        ),
      ),
    },
    {
      name: 'host_configure_result.agents',
      frame: session(
        hostConfigureResult(
          'request-6',
          { ...unsetHostConfiguration(), agent: AGENT, agents: [CLAUDE_ENTRY] },
          [],
        ),
      ),
    },
    {
      name: 'host_configure_result.endpoints',
      frame: session(
        hostConfigureResult('request-6', { ...unsetHostConfiguration(), endpoints: [ENDPOINT] }, []),
      ),
    },
    {
      name: 'host_configure_result.refused',
      frame: session(
        hostConfigureResult('request-6', unsetHostConfiguration(), [], {
          reason: 'config-key-unknown',
          detail: 'PERISCOPE_HOST_ID is not a key this host takes over the wire',
        }),
      ),
    },
  ],
  workspace_list: [{ name: 'workspace_list.from-start', frame: session(workspaceList('request-7')) }],
  workspace_list_result: [
    {
      name: 'workspace_list_result.page',
      frame: session(
        workspaceListResult(
          'request-7',
          [
            {
              key: 'session-150',
              path: '/srv/repo-workspaces/session-150',
              branch: 'repo/session-150',
              head: '2222222222222222222222222222222222222222',
              detached: false,
              locked: false,
              prunable: false,
              merged: true,
              aheadCount: 0,
              lastCommitAt: '2026-09-09T08:30:00+00:00',
            },
            {
              key: 'solo-detached',
              path: '/srv/repo-workspaces/solo-detached',
              branch: null,
              head: null,
              detached: true,
              locked: true,
              prunable: true,
              merged: null,
              aheadCount: null,
              lastCommitAt: null,
            },
          ],
          { totalCount: 27, nextIndex: 25, defaultBranch: 'main' },
        ),
      ),
    },
    // Protocol 19: a host serving a further repository names each entry's repository, null for the home one.
    {
      name: 'workspace_list_result.repositories',
      frame: session(
        workspaceListResult(
          'request-7',
          [
            {
              key: 'effort-1',
              path: '/srv/repo-workspaces/effort-1',
              branch: 'repo/effort-1',
              head: '2222222222222222222222222222222222222222',
              detached: false,
              locked: false,
              prunable: false,
              merged: false,
              aheadCount: 2,
              lastCommitAt: '2026-09-09T08:30:00+00:00',
              repository: null,
            },
            {
              key: 'effort-1',
              path: '/srv/repo-workspaces/.repositories/tools/effort-1',
              branch: 'tools/effort-1',
              head: '3333333333333333333333333333333333333333',
              detached: false,
              locked: false,
              prunable: false,
              merged: false,
              aheadCount: 1,
              lastCommitAt: '2026-09-09T08:00:00+00:00',
              repository: 'tools',
            },
          ],
          { totalCount: 2, defaultBranch: 'main' },
        ),
      ),
    },
    {
      name: 'workspace_list_result.refused',
      frame: session(
        workspaceListResult(
          'request-7',
          [],
          { totalCount: 0 },
          { reason: 'workspace-list-failed', detail: 'no provider' },
        ),
      ),
    },
  ],
  repository_list: [
    { name: 'repository_list.root', frame: session(repositoryList('request-9')) },
    { name: 'repository_list.subdirectory', frame: session(repositoryList('request-9', 'docs')) },
  ],
  repository_list_result: [
    {
      name: 'repository_list_result.entries',
      frame: session(
        repositoryListResult('request-9', [
          { name: 'README.md', directory: false, sizeBytes: 4096, mtimeMs: 1_757_400_000_000 },
          { name: 'guides', directory: true, sizeBytes: 0, mtimeMs: 1_757_400_000_000 },
        ]),
      ),
    },
    {
      name: 'repository_list_result.refused',
      frame: session(
        repositoryListResult('request-9', [], false, {
          reason: 'repository-path-escape',
          detail: 'outside the repository root',
        }),
      ),
    },
  ],
  repository_read: [
    {
      name: 'repository_read.head',
      frame: session(repositoryRead('request-10', 'docs/guides/getting-started.md', 16384)),
    },
    {
      name: 'repository_read.paged',
      frame: session(repositoryRead('request-12', 'docs/guides/getting-started.md', 49152, 49152)),
    },
  ],
  repository_read_result: [
    {
      name: 'repository_read_result.truncated',
      frame: session(
        repositoryReadResult('request-10', { text: '# The brief\n', sizeBytes: 20480, truncated: true }),
      ),
    },
    // A walk of one 70656-byte file at the default maxBytes, as a host answers it: the head ends at
    // 49152 (`.page`), the paged ask continues there (`repository_read.paged`) and its answer is the
    // last page (`.last`).
    {
      name: 'repository_read_result.page',
      frame: session(
        repositoryReadResult('request-13', {
          text: '## Platform state\n',
          sizeBytes: 70656,
          truncated: true,
          nextOffset: 49152,
        }),
      ),
    },
    {
      name: 'repository_read_result.last',
      frame: session(
        repositoryReadResult('request-12', {
          text: 'the end of the brief\n',
          sizeBytes: 70656,
          truncated: false,
          nextOffset: null,
        }),
      ),
    },
    {
      name: 'repository_read_result.refused-past-end',
      frame: session(
        // An ask at 98304 on the same file.
        repositoryReadResult(
          'request-15',
          { text: null, sizeBytes: 0, truncated: false, nextOffset: null },
          {
            reason: 'repository-read-failed',
            detail: 'the offset 98304 is past the end of the file (70656 bytes)',
          },
        ),
      ),
    },
    {
      name: 'repository_read_result.refused-past-ceiling',
      frame: session(
        // An ask at 589824 on a 614400-byte file: inside the file, past the bound.
        repositoryReadResult(
          'request-14',
          { text: null, sizeBytes: 0, truncated: false, nextOffset: null },
          {
            reason: 'repository-read-failed',
            detail:
              'the offset 589824 is past the 524288 bytes the repository read pages through; the head of any file is read at offset 0',
          },
        ),
      ),
    },
    {
      name: 'repository_read_result.refused',
      frame: session(
        repositoryReadResult(
          'request-10',
          { text: null, sizeBytes: 0, truncated: false },
          { reason: 'repository-read-failed', detail: 'the path is not a file' },
        ),
      ),
    },
  ],
  workspace_read: [
    {
      name: 'workspace_read.page',
      frame: session(workspaceRead('request-11', 'workspace-7', 'notes/progress.md', 49152, 16384)),
    },
  ],
  workspace_read_result: [
    {
      name: 'workspace_read_result.page',
      frame: session(
        workspaceReadResult('request-11', { text: '## Progress\n', sizeBytes: 81920, nextOffset: 65536 }),
      ),
    },
    {
      name: 'workspace_read_result.last',
      frame: session(
        workspaceReadResult('request-11', { text: 'done\n', sizeBytes: 81920, nextOffset: null }),
      ),
    },
    {
      name: 'workspace_read_result.refused',
      frame: session(
        workspaceReadResult(
          'request-11',
          { text: null, sizeBytes: 0, nextOffset: null },
          { reason: 'workspace-path-escape', detail: "the path resolves outside the workspace's directory" },
        ),
      ),
    },
  ],
  link_hello: [
    {
      name: 'link_hello.full',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: ['bulk-post', 'workspace:git-worktree', 'workspace:branch-scheme'],
        cursors: [{ sessionId: 'session-1', seq: 4 }],
        configuration: {
          repositoryRoot: '/srv/repo',
          workspaceRoot: '/srv/repo-workspaces',
          branchScheme: '{repo}/{key}',
          transcriptsRoot: '/home/agent/.claude/projects',
          controllerUrl: 'wss://controller.example/periscope/link',
          decisionUrl: 'https://controller.example/periscope/decision',
          agentHome: '/home/agent/.claude',
          plugins: [{ name: 'loop', version: '0.1.0', path: '/srv/plugins/loop' }],
          agent: AGENT,
        },
        pendingRestart: ['PERISCOPE_DECISION_URL'],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    // The twin of `link_hello.agents` at protocol 21: each runtime entry states what its gate holds.
    {
      name: 'link_hello.agents-gate-facts',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [
            { ...CLAUDE_ENTRY, rewritesInput: true, setterTiming: 'next-turn' },
            { ...CODEX_ENTRY, rewritesInput: false, setterTiming: 'next-turn' },
          ],
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agents',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [CLAUDE_ENTRY, UNAVAILABLE_ENTRY],
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.endpoints',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: { ...unsetHostConfiguration(), endpoints: [ENDPOINT] },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    // Protocol 19: the repositories a host serves, its home one first.
    {
      name: 'link_hello.repositories',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: ['workspace:git-worktree'],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          repositoryRoot: '/srv/home',
          workspaceRoot: '/srv/ws',
          branchScheme: '{repo}/{key}',
          repositories: [
            { name: 'home', root: '/srv/home', defaultBranch: 'main' },
            { name: 'tools', root: '/srv/tools', defaultBranch: null },
          ],
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agents-codex',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: { ...unsetHostConfiguration(), agent: AGENT, agents: [CLAUDE_ENTRY, CODEX_ENTRY] },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agents-qwen-code',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [CLAUDE_ENTRY, CODEX_ENTRY, QWEN_CODE_ENTRY],
          agentSkills: [...AGENT_SKILLS, { runtime: 'qwen-code', naming: 'bare', delivery: 'per-session' }],
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agents-pi',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [CLAUDE_ENTRY, CODEX_ENTRY, QWEN_CODE_ENTRY, PI_ENTRY],
          agentSkills: [
            ...AGENT_SKILLS,
            { runtime: 'qwen-code', naming: 'bare', delivery: 'per-session' },
            { runtime: 'pi', naming: 'bare', delivery: 'per-session' },
          ],
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agent-skills',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [CLAUDE_ENTRY, CODEX_ENTRY],
          agentSkills: AGENT_SKILLS,
        },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    // A hello from a host one release behind, as such a host sends it: it decodes here unchanged.
    {
      name: 'link_hello.protocol-15',
      frame: control({
        kind: 'link_hello',
        protocolVersion: 15,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: {
          ...unsetHostConfiguration(),
          agent: AGENT,
          agents: [CLAUDE_ENTRY],
          endpoints: [ENDPOINT],
        },
        pendingRestart: [],
        protocolRange: { min: 14, max: 15 },
      }),
    },
    {
      name: 'link_hello.agents-unread',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: { ...unsetHostConfiguration(), agent: null, agents: null },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.agent-unread',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: { ...unsetHostConfiguration(), agent: null },
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
    {
      name: 'link_hello.empty',
      frame: control({
        kind: 'link_hello',
        protocolVersion: PROTOCOL_VERSION,
        hostId: 'host-1',
        capabilities: [],
        cursors: [],
        configuration: unsetHostConfiguration(),
        pendingRestart: [],
        protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
      }),
    },
  ],
  link_welcome: [
    {
      name: 'link_welcome.full',
      frame: control({
        kind: 'link_welcome',
        protocolVersion: PROTOCOL_VERSION,
        protocolRange: null,
        capabilities: ['bulk-post'],
        cursors: [{ sessionId: 'session-1', seq: 3 }],
      }),
    },
    {
      name: 'link_welcome.empty',
      frame: control({
        kind: 'link_welcome',
        protocolVersion: PROTOCOL_VERSION,
        protocolRange: null,
        capabilities: [],
        cursors: [],
      }),
    },
  ],
  link_ack: [
    {
      name: 'link_ack.cursors',
      frame: control({
        kind: 'link_ack',
        cursors: [
          { sessionId: 'session-1', seq: 4 },
          { sessionId: 'session-2', seq: 0 },
        ],
      }),
    },
    { name: 'link_ack.empty', frame: control({ kind: 'link_ack', cursors: [] }) },
  ],
  link_ping: [{ name: 'link_ping.nonce', frame: control({ kind: 'link_ping', nonce: 'nonce-1' }) }],
  link_pong: [{ name: 'link_pong.nonce', frame: control({ kind: 'link_pong', nonce: 'nonce-1' }) }],
  link_bye: [{ name: 'link_bye.cause', frame: control({ kind: 'link_bye', cause: 'shutdown' }) }],
} satisfies Record<SessionPayloadKind | ControlPayloadKind, readonly AuthoredFrame[]>;

const KINDS: readonly string[] = Object.keys(AUTHORED);

// ---------------------------------------------------------------------------
// The authored wires: bytes no frame of this build encodes to. The refusals, and the tolerances
// (an older or newer peer's shape that must decode). `decoded` is stated, not recorded, so a
// codec that starts answering differently reddens here rather than being accepted by a rewrite.
// ---------------------------------------------------------------------------

interface AuthoredWire {
  readonly name: string;
  readonly wire: string;
  readonly expect: Expectation;
  readonly decoded?: unknown;
}

const sessionWire = (
  payload: Record<string, unknown>,
  envelope: Record<string, unknown> = {},
  seq = 1,
): string => JSON.stringify({ frame: 'session', sessionId: 'session-1', seq, at: AT, payload, ...envelope });

const controlWire = (payload: Record<string, unknown>): string =>
  JSON.stringify({ frame: 'control', at: AT, payload });

const refused = (reason: string): Expectation => ({ decode: 'refused', reason });
const OK: Expectation = { decode: 'ok' };

/** The wire, decoded exactly as parsed: decode adds nothing and strips nothing. */
const asParsed = (name: string, wire: string): AuthoredWire => ({
  name,
  wire,
  expect: OK,
  decoded: JSON.parse(wire) as unknown,
});

const WITHOUT_STAT_PAIR = sessionWire({ kind: 'bulk_delivered', deliveryId: 'delivery-1', byteCount: 7 });
const ENTRY_WITHOUT_CWD = sessionWire({
  kind: 'transcript_list_result',
  requestId: 'request-2',
  entries: [
    { projectSlug: 'C--work-repo', sessionId: 'agent-session-1', sizeBytes: 12, mtimeMs: 1_700_000_000_000 },
  ],
  totalCount: 1,
  nextIndex: null,
});

/** A frame encode must refuse: the shape decode would refuse, or a reason this host does not declare. */
interface AuthoredMalformed {
  readonly name: string;
  readonly frame: unknown;
  readonly reason: string;
}

const AUTHORED_MALFORMED: readonly AuthoredMalformed[] = [
  // The well-formed twin is `session_update.agent-item-tool-result`; only the status differs.
  {
    name: 'refused.encode.undeclared-tool-result-status',
    frame: session(
      agentItemUpdate('codex', { ...ITEM_TOOL_RESULT, status: 'skipped' } as unknown as AgentItem, AT),
    ),
    reason: 'frame-malformed',
  },
  // The well-formed twin is `link_hello.agent-skills`; only one delivery word differs.
  {
    name: 'refused.encode.undeclared-skill-delivery',
    frame: control({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agentSkills: [
          { runtime: 'claude', naming: 'namespaced', delivery: 'per-turn' } as unknown as HostAgentSkills,
        ],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.seq-zero',
    frame: { frame: 'session', sessionId: 'session-1', seq: 0, at: AT, payload: { kind: 'session_cancel' } },
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.empty-at',
    frame: { frame: 'session', sessionId: 'session-1', seq: 1, at: '', payload: { kind: 'session_cancel' } },
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.empty-session-id',
    frame: { frame: 'session', sessionId: '', seq: 1, at: AT, payload: { kind: 'session_cancel' } },
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.missing-member',
    frame: {
      frame: 'session',
      sessionId: 'session-1',
      seq: 1,
      at: AT,
      payload: { kind: 'session_new', cwd: '/work/repo', correlationId: null, request: null, gate: null },
    },
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-wire-refusal',
    frame: {
      frame: 'session',
      sessionId: 'session-1',
      seq: 1,
      at: AT,
      payload: {
        kind: 'session_update',
        body: {
          update: 'wire_refusal',
          refusal: { reason: 'a-reason-this-host-does-not-declare', detail: '' },
          expected: 1,
          received: 2,
        },
      },
    },
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-cost-basis',
    frame: session(
      agentFactsUpdate(
        {
          ...FACT_TURN_RECORD,
          totals: { ...FACT_TURN_RECORD.totals!, costBasis: 'a-basis-this-host-does-not-declare' as 'list' },
        },
        'message-uuid-2',
        AT,
      ),
    ),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-fact-kind',
    frame: session(
      agentFactsUpdate(
        { ...FACT_SESSION_HANDLE, kind: 'a-kind-this-host-does-not-declare' as 'session_handle' },
        'message-uuid-1',
        AT,
      ),
    ),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-fragment-channel',
    frame: session(agentFragmentDelta('claude', 'a-channel-this-host-does-not-declare' as 'text', 'x', null)),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-tier-level',
    frame: session(
      stateTransitionUpdate({
        ...TRANSITION_READY,
        controlTier: { level: 'a-level-this-host-does-not-declare' as 'none', degrades: [] },
      }),
    ),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-agent-tier-level',
    frame: control({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agents: [
          {
            ...CLAUDE_ENTRY,
            controlTier: { level: 'a-level-this-host-does-not-declare' as 'none', degrades: [] },
          },
        ],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-setter-timing',
    frame: control({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agents: [
          {
            ...CLAUDE_ENTRY,
            rewritesInput: true,
            setterTiming: 'a-timing-this-host-does-not-declare' as 'now',
          },
        ],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-wire-api',
    frame: control({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        endpoints: [{ ...ENDPOINT, wireApi: 'a-wire-api-this-host-does-not-declare' as 'openai-chat' }],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    reason: 'frame-malformed',
  },
  {
    name: 'refused.encode.undeclared-configure-refusal',
    frame: {
      frame: 'session',
      sessionId: 'session-1',
      seq: 1,
      at: AT,
      payload: {
        kind: 'host_configure_result',
        requestId: 'request-1',
        configuration: {
          repositoryRoot: null,
          workspaceRoot: null,
          branchScheme: null,
          transcriptsRoot: null,
          controllerUrl: null,
          decisionUrl: null,
          agentHome: null,
        },
        overriddenByEnvironment: [],
        pendingRestart: [],
        refusal: { reason: 'a-reason-this-host-does-not-declare', detail: '' },
      },
    },
    reason: 'frame-malformed',
  },
];

const AUTHORED_WIRES: readonly AuthoredWire[] = [
  // Refusals.
  { name: 'refused.not-json', wire: 'not json at all', expect: refused('frame-not-json') },
  { name: 'refused.empty', wire: '', expect: refused('frame-not-json') },
  {
    name: 'refused.seq-zero',
    wire: sessionWire({ kind: 'session_cancel' }, {}, 0),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.unknown-kind',
    wire: sessionWire({ kind: 'session_teleport' }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.unknown-frame',
    wire: JSON.stringify({ frame: 'bulk', at: AT, payload: { kind: 'link_ping', nonce: 'n' } }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.missing-member',
    wire: sessionWire({
      kind: 'session_new',
      cwd: '/work/repo',
      correlationId: null,
      request: null,
      gate: null,
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.over-limit',
    wire: `{"padding":"${'x'.repeat(MAX_FRAME_BYTES)}"}`,
    expect: refused('frame-too-large'),
  },
  // The well-formed twin is `session_new.additional-repositories`; here one repository is named twice.
  {
    name: 'refused.session-new-repository-twice',
    wire: sessionWire({
      kind: 'session_new',
      cwd: null,
      workspaceKey: null,
      correlationId: null,
      request: null,
      gate: null,
      additionalRepositories: ['tools', 'tools'],
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_new.auto-compact-window`; only the size differs: a size is whole
  // tokens, more than none. Which sizes the agent accepts is the host's to answer.
  ...(
    [
      ['refused.session-new-auto-compact-window-zero', 0],
      ['refused.session-new-auto-compact-window-fraction', 999_999.5],
    ] as const
  ).map(([name, autoCompactWindow]) => ({
    name,
    wire: sessionWire({
      kind: 'session_new',
      cwd: '/work/repo',
      workspaceKey: null,
      correlationId: null,
      request: { ...sessionNewRequest({ model: 'model-id' }), autoCompactWindow },
      gate: null,
    }),
    expect: refused('frame-malformed'),
  })),
  // The well-formed twin is `repository_read.paged`; only the offset differs: an offset is whole bytes.
  {
    name: 'refused.repository-read-offset-fraction',
    wire: sessionWire({
      kind: 'repository_read',
      requestId: 'request-12',
      path: 'docs/guides/getting-started.md',
      maxBytes: 49152,
      offset: 1.5,
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `repository_read_result.page`; only the next offset differs: a next page
  // starts after the first byte, and the last page says null.
  {
    name: 'refused.repository-read-result-next-offset-zero',
    wire: sessionWire({
      kind: 'repository_read_result',
      requestId: 'request-13',
      text: '## Platform state\n',
      sizeBytes: 70656,
      truncated: true,
      nextOffset: 0,
      refusal: null,
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.agent-item-tool-result`; only the exit code differs.
  {
    name: 'refused.malformed-agent-item',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'codex',
        item: { ...ITEM_TOOL_RESULT, exitCode: 0.5 },
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.agent-item-agent-text`; only the text's length differs.
  {
    name: 'refused.agent-item-over-budget',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'codex',
        item: { ...ITEM_AGENT_TEXT, text: 'x'.repeat(MAX_AGENT_ITEM_BYTES) },
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.agent-item-parent`; only the parent's length differs.
  {
    name: 'refused.agent-item-parent-past-bound',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'claude',
        item: { ...ITEM_AGENT_TEXT, parentId: 'x'.repeat(MAX_FACT_TEXT_LENGTH + 1) },
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.agent-item-agent-text-aborted`; only the flag's type differs.
  {
    name: 'refused.agent-item-aborted-as-a-word',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'claude',
        item: { ...ITEM_AGENT_TEXT, final: null, aborted: 'yes' },
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.agent-facts-tasks-settled-reason`; only the word's length differs.
  {
    name: 'refused.agent-facts-task-reason-past-bound',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_facts',
        fact: {
          ...FACT_TASKS,
          settled: [
            {
              taskId: 'shell-2',
              type: 'local_bash',
              status: 'stopped',
              reason: 'x'.repeat(MAX_FACT_WORD_LENGTH + 1),
            },
          ],
        },
        sourceId: 'message-uuid-4',
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin of each below is `session_update.agent-facts-tasks-reported`; one member differs.
  ...(
    [
      [
        'refused.agent-facts-task-tool-use-id-past-bound',
        { toolUseId: 'x'.repeat(MAX_FACT_TEXT_LENGTH + 1) },
      ],
      ['refused.agent-facts-task-summary-past-bound', { summary: 'x'.repeat(MAX_FACT_TEXT_LENGTH + 1) }],
      [
        'refused.agent-facts-task-summary-non-bmp-past-bound',
        { summary: NON_BMP.repeat(MAX_FACT_TEXT_LENGTH + 1) },
      ],
      [
        'refused.agent-facts-task-output-file-past-bound',
        { outputFile: 'x'.repeat(MAX_FACT_TEXT_LENGTH + 1) },
      ],
      [
        'refused.agent-facts-task-usage-fraction',
        { usage: { tokens: 1200.5, toolUses: 3, durationMs: 4500 } },
      ],
    ] as const
  ).map(([name, member]) => ({
    name,
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_facts',
        fact: { ...FACT_TASKS_REPORTED, running: [{ ...FACT_TASKS_REPORTED.running[0], ...member }] },
        sourceId: 'message-uuid-4',
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  })),
  // The well-formed twin is `session_update.agent-facts-usage-sample`; only the count differs.
  {
    name: 'refused.malformed-agent-facts',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_facts',
        fact: { ...FACT_USAGE_SAMPLE, contextTokens: 133246.5 },
        sourceId: 'message-uuid-3',
        observedAt: AT,
      },
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.agent-facts-negative-count',
    wire: sessionWire({
      kind: 'session_update',
      body: { update: 'agent_facts', fact: { ...FACT_COMPACTION, tokensBefore: -1 }, sourceId: null },
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.agent-facts-without-fact',
    wire: sessionWire({
      kind: 'session_update',
      body: { update: 'agent_facts', sourceId: 'message-uuid-1' },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `session_update.state-transition-control-tier`; only `degrades` differs.
  {
    name: 'refused.malformed-control-tier',
    wire: sessionWire({
      kind: 'session_update',
      body: {
        update: 'state_transition',
        transition: {
          ...TRANSITION_READY_WITH_TIER,
          controlTier: { level: 'intercepted', degrades: 'none' },
        },
      },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `link_hello.agents`; only the entry's `models` differs.
  {
    name: 'refused.malformed-agent-entry',
    wire: controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agent: AGENT,
        agents: [{ ...CLAUDE_ENTRY, models: 'all' }],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.agents-past-bound',
    wire: controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agents: Array.from({ length: MAX_AGENT_ENTRIES + 1 }, () => UNAVAILABLE_ENTRY),
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    expect: refused('frame-malformed'),
  },
  // The well-formed twin is `link_hello.endpoints`; only the entry's `models` differs.
  {
    name: 'refused.malformed-endpoint-entry',
    wire: controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: { ...unsetHostConfiguration(), endpoints: [{ ...ENDPOINT, models: 'all' }] },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.endpoints-past-bound',
    wire: controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        endpoints: Array.from({ length: MAX_ENDPOINTS + 1 }, (_, index) => ({
          ...ENDPOINT,
          name: `endpoint-${index}`,
        })),
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
    expect: refused('frame-malformed'),
  },
  {
    name: 'refused.malformed-agent-fragment',
    wire: sessionWire({
      kind: 'session_delta',
      body: { update: 'agent_fragment', runtime: 'claude', channel: 'text', text: 5, parentId: null },
    }),
    expect: refused('frame-malformed'),
  },

  // Tolerances: an unknown key survives at either level, on either frame.
  asParsed(
    'session_prompt.unknown-frame-key',
    sessionWire({ kind: 'session_prompt', text: 'hello' }, { futureField: 'from a newer peer' }),
  ),
  asParsed(
    'session_prompt.unknown-payload-key',
    sessionWire({ kind: 'session_prompt', text: 'hello', futureField: 'from a newer peer' }),
  ),
  asParsed(
    'link_ping.unknown-payload-key',
    controlWire({ kind: 'link_ping', nonce: 'nonce-1', futureField: 'from a newer peer' }),
  ),

  // Tolerances: a lone surrogate, which `JSON.stringify` writes as a `\u` escape and `JSON.parse` reads
  // back as written. In a member name of an item's own, in a member name at the frame's top level, and as
  // a key and inside a value of a tool's input, each decodes as it was sent.
  asParsed(
    'session_update.agent-item-lone-surrogate-member',
    sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'claude',
        item: { ...ITEM_AGENT_TEXT, '\ud800': 'a member named by half a pair' },
        observedAt: AT,
      },
    }),
  ),
  asParsed(
    'session_prompt.lone-surrogate-frame-key',
    sessionWire({ kind: 'session_prompt', text: 'hello' }, { '\udfff': 'a member named by half a pair' }),
  ),
  asParsed(
    'session_update.agent-item-lone-surrogate-tool-input',
    sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_item',
        runtime: 'claude',
        item: { ...ITEM_TOOL_CALL, input: { command: 'echo \ud83d', '\udc00': 'half a pair' } },
        observedAt: AT,
      },
    }),
  ),

  // Tolerances: the two members the codec defaults when an older peer omits them.
  {
    name: 'bulk_delivered.without-stat-pair',
    wire: WITHOUT_STAT_PAIR,
    expect: OK,
    decoded: session(bulkDelivered('delivery-1', 7)),
  },
  {
    name: 'transcript_list_result.entry-without-cwd',
    wire: ENTRY_WITHOUT_CWD,
    expect: OK,
    decoded: session(
      transcriptListResult(
        'request-2',
        [
          {
            projectSlug: 'C--work-repo',
            sessionId: 'agent-session-1',
            sizeBytes: 12,
            mtimeMs: 1_700_000_000_000,
            cwd: null,
          },
        ],
        {
          totalCount: 1,
        },
      ),
    ),
  },

  // Tolerance: a refusal reason this build does not declare decodes with the raw word kept.
  asParsed(
    'bulk_failed.unknown-reason',
    sessionWire({
      kind: 'bulk_failed',
      deliveryId: 'delivery-1',
      refusal: { reason: 'a-reason-from-a-newer-peer', detail: 'the controller answered 503' },
    }),
  ),

  // Tolerances: the protocol-11 shapes, which carry none of the members protocol 12 added. Each
  // decodes as sent, with nothing added: an absent optional member stays absent.
  asParsed(
    'link_hello.protocol-11-without-agent',
    controlWire({
      kind: 'link_hello',
      protocolVersion: 11,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: unsetHostConfiguration(),
      pendingRestart: [],
      protocolRange: { min: 10, max: 11 },
    }),
  ),
  asParsed(
    'session_configure.protocol-11-without-effort',
    sessionWire({ kind: 'session_configure', model: 'model-id', permissionMode: null, thinking: null }),
  ),
  // Tolerances: a fact a newer peer adds, a vocabulary word a newer peer adds, and a fact whose
  // members a peer leaves unstated. Each decodes as sent.
  asParsed(
    'session_update.agent-facts-unknown-kind',
    sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_facts',
        fact: { kind: 'a-kind-from-a-newer-peer', runtime: 'claude', anything: [1, 2] },
        sourceId: 'message-uuid-9',
      },
    }),
  ),
  asParsed(
    'session_update.agent-facts-unknown-cost-basis',
    sessionWire({
      kind: 'session_update',
      body: {
        update: 'agent_facts',
        fact: {
          ...FACT_TURN_RECORD,
          totals: { ...FACT_TURN_RECORD.totals, costBasis: 'a-basis-from-a-newer-peer' },
        },
        sourceId: 'message-uuid-2',
      },
    }),
  ),
  asParsed(
    'session_update.agent-facts-members-unstated',
    sessionWire({ kind: 'session_update', body: { update: 'agent_facts', fact: { kind: 'usage_sample' } } }),
  ),
  // Tolerances: a control-tier level a newer peer adds, on a transition and on a runtime entry.
  asParsed(
    'session_update.state-transition-unknown-tier-level',
    sessionWire({
      kind: 'session_update',
      body: {
        update: 'state_transition',
        transition: {
          ...TRANSITION_READY,
          controlTier: { level: 'a-level-from-a-newer-peer', degrades: [] },
        },
      },
    }),
  ),
  asParsed(
    'link_hello.agents-unknown-tier-level',
    controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agents: [{ ...CLAUDE_ENTRY, controlTier: { level: 'a-level-from-a-newer-peer', degrades: [] } }],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
  ),
  // Tolerance: a setter timing a newer peer adds, on a runtime entry.
  asParsed(
    'link_hello.agents-unknown-setter-timing',
    controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        agents: [{ ...CLAUDE_ENTRY, rewritesInput: true, setterTiming: 'a-timing-from-a-newer-peer' }],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
  ),
  // Tolerance: a wire API a newer peer adds, on an endpoint entry.
  asParsed(
    'link_hello.endpoints-unknown-wire-api',
    controlWire({
      kind: 'link_hello',
      protocolVersion: PROTOCOL_VERSION,
      hostId: 'host-1',
      capabilities: [],
      cursors: [],
      configuration: {
        ...unsetHostConfiguration(),
        endpoints: [{ ...ENDPOINT, wireApi: 'a-wire-api-from-a-newer-peer' }],
      },
      pendingRestart: [],
      protocolRange: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION },
    }),
  ),
  asParsed(
    'session_update.protocol-11-without-observed-at',
    sessionWire({
      kind: 'session_update',
      body: { update: 'agent_message', message: { type: 'result', subtype: 'success', num_turns: 1 } },
    }),
  ),
];

// ---------------------------------------------------------------------------
// From the authored cases to vector documents.
// ---------------------------------------------------------------------------

function vectorFromFrame(authored: AuthoredFrame): WireVector {
  const encoded = encode(authored.frame);
  if (!encoded.ok)
    throw new Error(`${authored.name}: the authored frame does not encode: ${encoded.refusal.detail}`);
  const base: WireVector = {
    name: authored.name,
    protocolVersion: PROTOCOL_VERSION,
    frame: authored.frame,
    wire: encoded.value,
    expect: OK,
  };
  const decoded = decode(encoded.value);
  if (decoded.ok && !sameJson(decoded.value, authored.frame)) return { ...base, decoded: decoded.value };
  return base;
}

function vectorFromWire(authored: AuthoredWire): WireVector {
  const base: WireVector = {
    name: authored.name,
    protocolVersion: PROTOCOL_VERSION,
    frame: null,
    wire: authored.wire,
    expect: authored.expect,
  };
  return authored.decoded === undefined ? base : { ...base, decoded: authored.decoded };
}

function vectorFromMalformed(authored: AuthoredMalformed): WireVector {
  return {
    name: authored.name,
    protocolVersion: PROTOCOL_VERSION,
    frame: authored.frame as Frame,
    wire: null,
    expect: { encode: 'refused', reason: authored.reason },
  };
}

function authoredVectors(): WireVector[] {
  const fromFrames = Object.values(AUTHORED).flatMap((cases: readonly AuthoredFrame[]) =>
    cases.map(vectorFromFrame),
  );
  return [
    ...fromFrames,
    ...AUTHORED_WIRES.map(vectorFromWire),
    ...AUTHORED_MALFORMED.map(vectorFromMalformed),
  ];
}

// ---------------------------------------------------------------------------
// The checks a file must pass, as failure strings so a control can prove they fire.
// ---------------------------------------------------------------------------

function firstDifference(left: string, right: string): number {
  const shorter = Math.min(left.length, right.length);
  for (let index = 0; index < shorter; index += 1) if (left[index] !== right[index]) return index;
  return shorter;
}

function checkVector(vector: WireVector): string[] {
  const failures: string[] = [];
  const { name } = vector;

  if (vector.protocolVersion !== PROTOCOL_VERSION) {
    failures.push(
      `${name}: recorded at protocol ${vector.protocolVersion}, this build is ${PROTOCOL_VERSION}`,
    );
  }

  if ('encode' in vector.expect) {
    if (vector.frame === null) {
      failures.push(`${name}: an encode expectation needs a frame`);
    } else {
      const encoded = encode(vector.frame);
      if (encoded.ok) failures.push(`${name}: expected encode to refuse ${vector.expect.reason}, it encoded`);
      else if (encoded.refusal.reason !== vector.expect.reason)
        failures.push(
          `${name}: expected encode to refuse ${vector.expect.reason}, got ${encoded.refusal.reason}`,
        );
    }
    return failures;
  }
  if (vector.wire === null) {
    failures.push(`${name}: a decode expectation needs a wire`);
    return failures;
  }

  if (vector.frame !== null) {
    const encoded = encode(vector.frame);
    if (!encoded.ok) {
      failures.push(`${name}: the frame no longer encodes: ${encoded.refusal.reason}`);
    } else if (encoded.value !== vector.wire) {
      const at = firstDifference(encoded.value, vector.wire);
      failures.push(
        `${name}: wire differs from encode(frame) at byte ${at}: recorded ${JSON.stringify(vector.wire.slice(at, at + 40))}, encoded ${JSON.stringify(encoded.value.slice(at, at + 40))}`,
      );
    }
  }

  const decoded = decode(vector.wire);
  if (vector.expect.decode === 'ok') {
    if (!decoded.ok) {
      failures.push(
        `${name}: expected to decode, refused ${decoded.refusal.reason}: ${decoded.refusal.detail}`,
      );
    } else {
      const expected = vector.decoded === undefined ? vector.frame : vector.decoded;
      if (!sameJson(decoded.value, expected))
        failures.push(
          `${name}: decode(wire) differs from ${vector.decoded === undefined ? 'frame' : 'decoded'}`,
        );
    }
  } else if (decoded.ok) {
    failures.push(`${name}: expected refusal ${vector.expect.reason}, decoded`);
  } else if (decoded.refusal.reason !== vector.expect.reason) {
    failures.push(`${name}: expected refusal ${vector.expect.reason}, got ${decoded.refusal.reason}`);
  }

  return failures;
}

// ---------------------------------------------------------------------------
// The corpus on disk.
// ---------------------------------------------------------------------------

const lf = (text: string): string => text.replace(/\r\n/g, '\n');

function filesOnDisk(): string[] {
  if (!existsSync(VECTORS_DIR)) return [];
  return readdirSync(VECTORS_DIR)
    .filter((entry) => entry.endsWith('.json'))
    .sort();
}

function readVector(file: string): WireVector {
  return JSON.parse(lf(readFileSync(`${VECTORS_DIR}${file}`, 'utf8'))) as WireVector;
}

function rewriteCorpus(vectors: readonly WireVector[]): void {
  mkdirSync(VECTORS_DIR, { recursive: true });
  const wanted = new Set(vectors.map((vector) => `${vector.name}.json`));
  const removed = filesOnDisk().filter((file) => !wanted.has(file));
  for (const file of removed) rmSync(`${VECTORS_DIR}${file}`);

  let changed = 0;
  for (const vector of vectors) {
    const path = `${VECTORS_DIR}${vector.name}.json`;
    const text = render(vector);
    const before = existsSync(path) ? lf(readFileSync(path, 'utf8')) : null;
    if (before === text) continue;
    writeFileSync(path, text);
    changed += 1;
  }
  process.stdout.write(
    `wire-vectors: ${vectors.length} vector(s) in contracts/wire-vectors/, ${changed} written, ${removed.length} removed` +
      `${removed.length > 0 ? ` (${removed.join(', ')})` : ''}\n`,
  );
}

if (UPDATE) rewriteCorpus(authoredVectors());

// ---------------------------------------------------------------------------

test('every payload kind has at least one vector on disk, and every file names a kind or a refusal', () => {
  const files = filesOnDisk();
  assert.ok(
    files.length >= 40,
    `the corpus looks empty (${files.length} files); run \`npm run contracts:update\``,
  );

  const kindsOnDisk = new Set(files.map((file) => kindOf(file.replace(/\.json$/, ''))));
  const uncovered = KINDS.filter((kind) => !kindsOnDisk.has(kind));
  assert.deepEqual(uncovered, [], `payload kinds with no vector on disk: ${uncovered.join(', ')}`);

  const strangers = [...kindsOnDisk].filter((kind) => kind !== REFUSED_PREFIX && !KINDS.includes(kind));
  assert.deepEqual(strangers, [], `files naming a kind this build does not carry: ${strangers.join(', ')}`);
});

test('every vector on disk: version, encode byte for byte, decode outcome', () => {
  const failures: string[] = [];
  for (const file of filesOnDisk()) {
    const vector = readVector(file);
    if (`${vector.name}.json` !== file) failures.push(`${file}: names itself ${vector.name}`);
    failures.push(...checkVector(vector));
  }
  assert.deepEqual(
    failures,
    [],
    `the wire contract moved; run \`npm run contracts:update\` to accept:\n  ${failures.join('\n  ')}`,
  );
});

// The authored cases and the files must be the same text, or an edit to the cases above (a new
// variant, a changed fixture) passes here while the corpus a stranger reads says something else.
test('the corpus on disk is the current authoring, byte for byte', () => {
  const authored = new Map(authoredVectors().map((vector) => [`${vector.name}.json`, render(vector)]));
  const onDisk = filesOnDisk();

  const missing = [...authored.keys()].filter((file) => !onDisk.includes(file));
  const stale = onDisk.filter((file) => !authored.has(file));
  const differing = onDisk.filter(
    (file) => authored.has(file) && lf(readFileSync(`${VECTORS_DIR}${file}`, 'utf8')) !== authored.get(file),
  );

  const problems = [
    ...missing.map((file) => `missing: ${file}`),
    ...stale.map((file) => `stale: ${file}`),
    ...differing.map((file) => `differs: ${file}`),
  ];
  assert.deepEqual(
    problems,
    [],
    `the corpus is behind the authored cases; run \`npm run contracts:update\` to accept:\n  ${problems.join('\n  ')}`,
  );
});

test('every vector is under the frame limit except the one that exists to be over it', () => {
  for (const file of filesOnDisk()) {
    const vector = readVector(file);
    const over = new TextEncoder().encode(vector.wire ?? '').length > MAX_FRAME_BYTES;
    assert.equal(
      over,
      vector.name === 'refused.over-limit',
      `${vector.name} is ${over ? 'over' : 'under'} the limit`,
    );
  }
});

// Guards the detector, not the rule. A checker that reports nothing on a corrupted file is a
// corpus that pins nothing.
test('control: a corrupted wire, a stale version and a wrong expectation each fail the check', () => {
  const clean = vectorFromFrame({
    name: 'link_ping.control',
    frame: control({ kind: 'link_ping', nonce: 'nonce-1' }),
  });
  assert.deepEqual(checkVector(clean), [], 'the control vector must be clean before it is corrupted');

  // A corrupted wire fails twice: the bytes no longer match the frame, and what they decode to no
  // longer matches it either. Both are asserted so neither check can be dropped unnoticed.
  const corrupted = { ...clean, wire: (clean.wire ?? '').replace('nonce-1', 'nonce-2') };
  const wireFailures = checkVector(corrupted);
  assert.equal(wireFailures.length, 2, wireFailures.join('; '));
  assert.match(wireFailures[0] ?? '', /wire differs from encode\(frame\) at byte \d+/);
  assert.match(wireFailures[1] ?? '', /decode\(wire\) differs from frame/);

  const stale = { ...clean, protocolVersion: PROTOCOL_VERSION - 1 };
  assert.match(checkVector(stale).join('; '), /recorded at protocol/);

  const wrongExpectation: WireVector = { ...clean, expect: refused('frame-malformed') };
  assert.match(checkVector(wrongExpectation).join('; '), /expected refusal frame-malformed, decoded/);

  const wrongReason: WireVector = { ...clean, wire: 'not json', expect: refused('frame-malformed') };
  assert.match(checkVector(wrongReason).join('; '), /expected refusal frame-malformed, got frame-not-json/);

  const wrongDecoded: WireVector = { ...clean, decoded: control({ kind: 'link_ping', nonce: 'nonce-2' }) };
  assert.match(checkVector(wrongDecoded).join('; '), /decode\(wire\) differs from decoded/);
});

test('control: the authored cases cover both refusal and tolerance, and the corpus stays under one file per name', () => {
  const vectors = authoredVectors();
  const names = vectors.map((vector) => vector.name);
  assert.equal(new Set(names).size, names.length, 'two authored cases share a name');

  const refusals = vectors.filter(
    (vector) => 'decode' in vector.expect && vector.expect.decode === 'refused',
  );
  const reasons = new Set(refusals.map((vector) => (vector.expect as { reason: string }).reason));
  assert.deepEqual([...reasons].sort(), ['frame-malformed', 'frame-not-json', 'frame-too-large']);

  const encodeRefusals = vectors.filter((vector) => 'encode' in vector.expect);
  assert.ok(encodeRefusals.length >= 6, `too few encode-refusal vectors: ${encodeRefusals.length}`);

  const tolerated = vectors.filter(
    (vector) => vector.frame === null && 'decode' in vector.expect && vector.expect.decode === 'ok',
  );
  assert.ok(tolerated.length >= 5, `too few tolerance vectors: ${tolerated.length}`);
  assert.ok(
    vectors.every(
      (vector) =>
        vector.frame !== null ||
        ('decode' in vector.expect && vector.expect.decode === 'refused') ||
        vector.decoded !== undefined,
    ),
  );
});
