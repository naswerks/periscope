/**
 * The agent SDK seam: the only module in this package that starts an agent process, and the one
 * that re-exports the SDK's types for every layer above.
 *
 * It is not the only file that names `@anthropic-ai/claude-agent-sdk`. Three others in
 * `src/host/` import it (the MCP server builder, the store adapter and the telemetry reader),
 * because each bridges one SDK shape and none of them spawns anything, and the package facts read
 * its manifest. The rule the pin enforces is the directory, not this file; what remains unique here
 * is `query()`.
 *
 * It lives in `src/host/` because calling `query()` spawns a real CLI subprocess. The boundary this
 * directory holds is stated as "nothing outside `src/host/` touches the filesystem, spawns a
 * process, or reads the machine", and a package import that spawns is exactly as privileged as
 * `node:child_process` even though no lint rule would have noticed. Pinned by
 * src/pins/sdk-confinement.test.ts.
 *
 * Everything above this file works in the package's own vocabulary and never imports the SDK, so
 * "what starts a process, and with what?" has one answer. The SDK types the layer above genuinely
 * needs are re-exported here rather than imported there; a type-only import would still name the
 * specifier, and one place naming it is the whole point.
 *
 * `windowsHide` is not a knob this package has, and it does not need to be. Node's default is
 * `false` (the widespread "true since Node 15" belief is wrong), and where no ancestor process owns
 * a console there is none to inherit, so every un-hidden spawn allocates a real visible window. It
 * is absent from the SDK's `Options`, but the SDK's own `spawnLocalProcess` passes
 * `windowsHide: true`, so the default path is correct. The trap is `spawnClaudeCodeProcess`: a
 * custom spawn function replaces that path entirely, and one written without `windowsHide`
 * reintroduces a flashing window on every spawn.
 *
 * Setters apply at the next turn. A model, permission mode, effort or thinking change is handed to the
 * CLI when it is asked for, and what was measured is that the session's next turn ran with it
 * (`docs/configuration.md` § Effort and § Thinking); whether a turn already running takes it was not, so
 * the hello says the next turn (`CLAUDE_GATE_FACTS`).
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  ModelInfo,
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  SDKUserMessage,
  SdkPluginConfig,
  SessionStore,
  SessionStoreFlush,
  SettingSource,
  SpawnOptions,
  SpawnedProcess,
  ThinkingConfig,
} from '@anthropic-ai/claude-agent-sdk';

import type { HostAgent, HostModel } from '../control/frames.js';
import { AsyncQueue } from '../core/async-queue.js';
import { describeFailure } from '../core/failure.js';
import { isAbsolutePath } from '../core/paths.js';
import { agentSdkFacts } from './package-facts.js';
import { isBypassMode } from './wire-request.js';

export type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  SDKMessage,
  SDKUserMessage,
  SdkPluginConfig,
  SessionStore,
  SessionStoreFlush,
  SettingSource,
  SpawnOptions,
  SpawnedProcess,
  ThinkingConfig,
  EffortLevel,
  PermissionMode,
};

/** Exactly the shape `Options.hooks` takes, so a composer above cannot drift from it. */
export type HookRegistrations = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/**
 * The message union's discriminator, as one string per shape — `type`, or `type/subtype` for the
 * `system` family.
 *
 * Derived from the union rather than listed, so a message type the SDK adds shows up as a missing
 * key wherever this is used exhaustively instead of being silently absent.
 */
type SystemSubtype = Extract<SDKMessage, { type: 'system' }>['subtype'];
export type MessageDiscriminator = Exclude<SDKMessage['type'], 'system'> | `system/${SystemSubtype}`;

/** The discriminator of one message, in the same form `MessageDiscriminator` names. */
export function discriminatorOf(message: SDKMessage): MessageDiscriminator {
  return message.type === 'system' ? (`system/${message.subtype}` as MessageDiscriminator) : message.type;
}

/** How the agent's process is created. Replaces the SDK's own local spawn when supplied. */
export type SpawnAgentProcess = (options: SpawnOptions) => SpawnedProcess;

/**
 * What the layer above asks for. Deliberately NOT the SDK's `Options`: composing it is pure work
 * that belongs outside this directory, and keeping the SDK's shape on this side of the seam is what
 * lets the composition be unit-tested with no process anywhere near it.
 */
export interface AgentProcessRequest {
  /** Absolute, always. The agent's working directory. */
  readonly cwd: string;
  /** The complete environment. Never merged with `process.env` — see sessions/spawn-env.ts. */
  readonly env: Record<string, string>;
  /**
   * Which on-disk settings tiers the agent may load. `[]` means none.
   *
   * The SDK loads ALL of them when this is omitted, so it is passed explicitly on every start: a
   * default that reads whatever files happen to be beside the working directory is not a default a
   * host can reason about.
   */
  readonly settingSources: readonly SettingSource[];
  readonly plugins: readonly SdkPluginConfig[] | null;
  /**
   * The hook callbacks this session runs. Passed straight through, never composed here.
   *
   * Each event maps to an ARRAY of matchers and the SDK runs every entry, so observation and
   * decision are separate registrations on the same event rather than one handler doing both. See
   * `hooks.ts` for the composer that merges them.
   */
  readonly hooks: HookRegistrations | null;
  /** A session id to continue. Null starts a new one. */
  readonly resume: string | null;
  /** With `resume`, continue into a NEW session id instead of extending the old one. */
  readonly fork: boolean;
  /**
   * Emit `stream_event` messages while the agent composes a turn.
   *
   * Nothing partial reaches the message stream without this: with it off there is no
   * `SDKPartialAssistantMessage` at all, so text arrives only when a block completes and a turn
   * cannot be rendered as it happens. It is also the precondition for any thinking prose.
   */
  readonly includePartialMessages: boolean;
  /**
   * How much of the agent's reasoning is emitted. `null` leaves the SDK's own default.
   *
   * The current models default to `display: 'omitted'`, so `{type:'adaptive'}` fires
   * `thinking_delta` events whose prose is EMPTY and a transcript goes quiet between tool calls;
   * `{type:'adaptive', display:'summarized'}` streams real reasoning text — which costs tokens on
   * the wire and puts reasoning into transcripts and mirrors, so it is asked for rather than
   * assumed. Requires `includePartialMessages`. A fixed budget (`enabled`) never arrives here: the
   * wire reader refuses it, because the current models reject it with a 400.
   */
  readonly thinking: ThinkingConfig | null;
  /**
   * Forward a subagent's full conversation, not only its tool calls.
   *
   * Off, the stream carries a subagent's `tool_use`/`tool_result` blocks and nothing else — enough
   * to count activity, not enough to read. On, its text and thinking arrive as ordinary messages
   * with `parent_tool_use_id` set, which is the only way a nested turn can be rendered live.
   */
  readonly forwardSubagentText: boolean;
  /**
   * The agent process's stderr, line by line.
   *
   * Wired on every start because some conditions are reported here and NOWHERE else — an untrusted
   * workspace voids its permission rules with a stderr line and no error.
   */
  readonly onStderr: ((data: string) => void) | null;
  /**
   * In-process MCP servers this session may call, by server name.
   *
   * This key enlarges the set of tools the gate must decide about. It is safe for a structural
   * reason, stated at `TOOL_SURFACE_OPTION_KEYS` below, and not for the reason the streaming keys
   * are safe.
   */
  readonly mcpServers: Readonly<Record<string, McpServerConfig>> | null;
  /**
   * Use ONLY the servers above, ignoring project `.mcp.json`, user settings, plugin MCP and on-disk
   * agent frontmatter. `null` leaves the SDK's own default.
   *
   * The composer above defaults this on (see sessions/registry.ts). It is the workspace-MCP
   * attack-surface switch: without it, a repository the host provisioned as a workspace can declare
   * its own MCP servers and the agent picks them up, which means a directory's CONTENTS decide what
   * tools exist. That is the one lane where a workspace becomes a tool-registration channel.
   */
  readonly strictMcpConfig: boolean | null;
  /**
   * Mirror this session's transcript to a store the embedder supplies. `null` mirrors nowhere.
   *
   * This object receives every message the agent saw. It is a confidentiality and egress surface,
   * and it must not be filed with the streaming keys, which only widen what this host itself
   * observes.
   *
   * What makes it safe is structural, and it is the same shape as the gate's no-matcher argument:
   * a store is a live object with methods, so it cannot be expressed in JSON and cannot cross the
   * link. It can only be supplied by the code that composes this host, which is the embedder. No
   * controller, and nothing arriving over the wire, can name a destination for a transcript. Pinned
   * by pins/persistence-egress.test.ts rather than left as a sentence.
   *
   * The one documented incompatibility is unreachable by construction. A store may not be
   * combined with session persistence turned off, because the mirror runs after the local write
   * succeeds. `persistSession` is not composable through this type, so the SDK's own default stands
   * and the combination cannot be built here.
   */
  readonly sessionStore: SessionStore | null;
  /**
   * How eagerly mirrored entries are flushed. `null` leaves the SDK's own default of batching.
   *
   * Eager gives near-real-time delivery at the cost of one call per frame with no coalescing, so it
   * is asked for rather than assumed. Ignored entirely when no store is set.
   */
  readonly sessionStoreFlush: SessionStoreFlush | null;
  /**
   * Create the process yourself, for a VM, a container or a remote machine.
   *
   * Two things a custom spawn loses, and both are silent.
   * 1. `windowsHide`. The SDK's own spawn passes it; Node's default is `false`, so a custom spawn
   *    written without it allocates a real visible window per session wherever no ancestor process
   *    owns a console. See this file's header.
   * 2. stderr. `SpawnedProcess` carries only stdin and stdout, so a custom spawn that does not
   *    route the child's stderr somewhere loses `onStderr` entirely, and the untrusted-workspace
   *    condition is reported only there.
   *
   * And one it must match: the settings, the MCP servers and the plugins travel over stdin
   * (`composeOptions`), and a hook this host decides through must be able to block when it fails, which a
   * CLI older than 2.1.327 does not take, so the CLI a custom spawn runs must be that new.
   */
  readonly spawn: SpawnAgentProcess | null;
  /**
   * Which model runs this session. `null` leaves the CLI's own default.
   *
   * Absent, not narrowed: `model` and `systemPrompt` were never among this type's keys, so adding
   * them filled a gap; it did not widen a security narrowing. The nine `SHADOWING_LANES` below are
   * a deliberate narrowing and they stay closed. Two different facts, and conflating them costs a
   * reader a whole cycle on the wrong objection.
   *
   * What made the gap expensive: a host that cannot state a model cannot run the same agent twice on
   * purpose, and every caller silently got whatever the installed CLI defaulted to.
   */
  readonly model: string | null;
  /**
   * What the agent is told at the start. `null` leaves the CLI's own preset.
   *
   * The one composable key that cannot be proven from the agent's own report. `AgentInitFacts`
   * below is lifted entirely out of the SDK's `system/init` message, and that message carries no
   * system prompt, so unlike `model`, `tools` or `mcpServers`, nothing coming back from the agent
   * confirms this took effect. It ships unproven-by-report, and that is stated here rather than left
   * for someone to discover while trying to write the assertion.
   *
   * Typed off the SDK's own option so it cannot drift from what `query()` accepts, beside the
   * runtime-neutral preset (`RuntimeDefaultPrompt`), which this process reads as Claude's own preset
   * with the same append.
   */
  readonly systemPrompt: SessionSystemPrompt | null;
  /**
   * The effort, in the runtime's own word. `null` leaves the runtime's own default. A Claude process
   * takes the SDK's levels (`EffortLevel`) and refuses any other word by name.
   */
  readonly effort: string | null;
  /**
   * The permission mode. `null` leaves the SDK's default. Deliberately opened: see
   * `CLI_PARITY_OPTION_KEYS` for the reason stated as data, and `SHADOWING_LANES` for what stays
   * closed. The gate's authority is the `PreToolUse` hook; a mode never pre-answers it.
   */
  readonly permissionMode: PermissionMode | null;
  /**
   * How large the conversation may grow before the agent compacts it, in tokens. `null` leaves the agent's
   * own default, which its settings files may set.
   *
   * It rides the one settings object this host composes (`claudeSettings`), because the SDK has no option
   * of its own for it, and outranks every settings file there. It answers no permission: what it changes
   * is when a conversation is summarised.
   */
  readonly autoCompactWindow: number | null;
}

/**
 * What the SDK accepts as a system prompt — a string, a list of strings, or a preset descriptor.
 *
 * Derived from `Options` rather than restated: this package's rule is that the types win, and a
 * hand-copied union is a second copy that can disagree with the first.
 */
export type AgentSystemPrompt = NonNullable<Options['systemPrompt']>;

/**
 * The instructions append in a form every runtime reads: the runtime keeps its own base instructions
 * and adds `append` in its own lane. Claude reads it as its `claude_code` preset with the same append.
 */
export interface RuntimeDefaultPrompt {
  readonly type: 'preset';
  readonly preset: 'runtime-default';
  readonly append?: string;
}

/** What a session request may name as its system prompt: the SDK's own forms, or the neutral preset. */
export type SessionSystemPrompt = AgentSystemPrompt | RuntimeDefaultPrompt;

/** Whether `prompt` is the runtime-neutral preset. */
export function isRuntimeDefaultPrompt(prompt: unknown): prompt is RuntimeDefaultPrompt {
  return (
    typeof prompt === 'object' &&
    prompt !== null &&
    (prompt as { type?: unknown }).type === 'preset' &&
    (prompt as { preset?: unknown }).preset === 'runtime-default'
  );
}

/** The effort levels the SDK declares, as values. */
const CLAUDE_EFFORT_LEVELS: readonly string[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] satisfies readonly EffortLevel[];

/** `word` as one of the SDK's effort levels; any other word is refused by name, never passed on. */
function claudeEffort(word: string): EffortLevel {
  if (!CLAUDE_EFFORT_LEVELS.includes(word)) {
    throw new Error(`effort is ${JSON.stringify(word)}; Claude takes ${CLAUDE_EFFORT_LEVELS.join(', ')}`);
  }
  return word as EffortLevel;
}

/** The system prompt as the SDK takes it: the neutral preset is Claude's own preset with its append. */
function claudeSystemPrompt(prompt: SessionSystemPrompt): AgentSystemPrompt {
  if (!isRuntimeDefaultPrompt(prompt)) return prompt;
  return prompt.append === undefined
    ? { type: 'preset', preset: 'claude_code' }
    : { type: 'preset', preset: 'claude_code', append: prompt.append };
}

/**
 * What every Claude session answers a message another session on this machine sends it: refused. Left
 * unset, the CLI delivers such a message when the two sessions' permission modes match, so a session the
 * operator runs in bypass elsewhere could reach a session this host runs in bypass.
 */
export const CROSS_SESSION_INBOUND = 'refuse' as const;

/** How many sent turns may wait for the agent to read them. Past it, `prompt()` says no. */
export const MAX_PENDING_PROMPTS = 16;

/**
 * Every key `Options` is composed from, as data.
 *
 * This is the permission-config pin's subject, and it is why that pin is a compile error rather
 * than a grep. The SDK's `Options` carries ten lanes that alter permission outcomes:
 * `permissionMode`, `settings`, `managedSettings`, `toolAliases`, `permissionPromptToolName`,
 * `allowedTools`, `disallowedTools`, `canUseTool`, `permissionPrompts` (whose `none` denies every
 * call that would have prompted), and the `permissions` block a settings object can carry. Nine of
 * them (`SHADOWING_LANES`) are unreachable, because a caller can only supply the
 * keys below and `startAgentProcess` composes `Options` from exactly these; `permissionMode` is the
 * one opened by name, in `CLI_PARITY_OPTION_KEYS`. Adding a composable option breaks this
 * declaration, and the pin fails at build time instead of when someone remembers to look.
 *
 * The composable set is declared as several lists, each with its own reason, because the moment two
 * different justifications share one constant, neither can be checked:
 *
 * - `STREAMING_OPTION_KEYS` select what the process emits, never what it may do. A widening for
 *   visibility is not a weakening for permission.
 * - `TOOL_SURFACE_OPTION_KEYS` change which tools exist. Read that list's note for why it is
 *   nonetheless safe.
 * - `PERSISTENCE_OPTION_KEYS` decide where the transcript goes: the egress lane. Its safety
 *   argument is structural and is pinned rather than stated.
 * - `AGENT_SELECTION_OPTION_KEYS` choose which agent runs and what it is told at the start.
 * - `CLI_PARITY_OPTION_KEYS` expose what the CLI itself exposes, including the one shadowing lane
 *   that is a posture rather than a rule file.
 *
 * The distinction that decides whether a widening is a weakening: `model` and `systemPrompt` were
 * absent, not narrowed. They were never among the composable keys, so opening them filled a gap.
 * The nine lanes in `SHADOWING_LANES` are a deliberate security narrowing and stay closed, and the
 * pin still asserts each one by name. A gap filled and a narrowing widened are different acts and
 * this file tells them apart.
 *
 * `toolAliases` is the one worth naming: it redirects tool names after the model emits them, so a
 * gate matching on `tool_name` would see the alias source while the target executed. A silent
 * mismatch, and unreachable here by construction.
 */
export const AGENT_PROCESS_REQUEST_KEYS = {
  cwd: true,
  env: true,
  settingSources: true,
  plugins: true,
  hooks: true,
  resume: true,
  fork: true,
  onStderr: true,
  spawn: true,
  includePartialMessages: true,
  thinking: true,
  forwardSubagentText: true,
  mcpServers: true,
  strictMcpConfig: true,
  sessionStore: true,
  sessionStoreFlush: true,
  model: true,
  systemPrompt: true,
  effort: true,
  permissionMode: true,
  autoCompactWindow: true,
} as const satisfies Record<keyof AgentProcessRequest, true>;

/**
 * The nine closed lanes, as data: the subject both permission pins are about.
 *
 * The defect this guards against: the lanes were once written out twice, once per pin, and the two
 * copies disagreed. The scan pin listed `permissionPrompt`, which does not exist in `sdk.d.ts` at
 * all, and omitted `permissions`, which does. So the "two mechanisms, one invariant" argument (a
 * type cannot see a module that reaches past the composer, a scan cannot see a type) was being made
 * by two lists guarding different sets, with the real option covered by only one of them.
 *
 * One declaration now, derived by both, and every name checked against the shipped types.
 */
export const SHADOWING_LANES: readonly string[] = [
  // `permissionMode` was deliberately removed from this list (CLI parity); see
  // `CLI_PARITY_OPTION_KEYS`. It is the one lane that is a posture the operator chooses in the open,
  // not a rule file or a pre-answer; the nine below are the latter and stay closed.
  'settings',
  'managedSettings',
  'toolAliases',
  'permissionPromptToolName',
  'allowedTools',
  'disallowedTools',
  'canUseTool',
  'permissions',
  // Who answers a call that would prompt: `none` denies every one of them outright, a pre-answer.
  'permissionPrompts',
];

/**
 * The keys that widened the composable set for visibility, kept as data so the reason is checkable
 * rather than remembered.
 *
 * One reason covers all three: each selects what the process emits. None appears in any permission
 * evaluation path, so none can change whether a tool runs, only how much of the run is visible.
 * That is why widening the set here does not weaken the boundary above.
 *
 * The pin asserts every member is composable and is none of the nine shadowing lanes, so a later
 * addition cannot join this list by assertion alone.
 */
export const STREAMING_OPTION_KEYS = [
  'includePartialMessages',
  'thinking',
  'forwardSubagentText',
] as const satisfies readonly (keyof AgentProcessRequest)[];

/**
 * The keys that change which tools exist: a different class from the streaming three, kept
 * separate so the two reasons cannot be confused for one.
 *
 * These are not data keys. `mcpServers` introduces tools, and `PreToolUse` fires for MCP tools and
 * inside subagents (observed, not assumed). So this widening enlarges the surface the gate must
 * cover, and the streaming keys' reason ("it only selects what is emitted") is false of it.
 *
 * Nor are they shadowing lanes. The closed lanes share one property: they can answer a permission
 * before the gate does. These answer nothing. What makes them safe is structural: `permissionHooks`
 * registers `PreToolUse` with no `matcher`, so a tool this host has never heard of reaches exactly
 * the same handler as `Bash`. Coverage is by construction rather than by enumeration, which is why a
 * tool set the host cannot predict is still a tool set the host decides about.
 *
 * If a `matcher` were ever introduced, this classification stops being true, and these two keys
 * become the first way to add a tool nothing decides about. That sentence is the whole reason this
 * list exists as data instead of as a decision somebody made once.
 *
 * `strictMcpConfig` belongs here because it acts on the same surface, but it moves the opposite
 * way: it only ever removes servers the host did not declare. It is the safe direction of the same
 * lane, and grouping them keeps that visible.
 */
export const TOOL_SURFACE_OPTION_KEYS = [
  'mcpServers',
  'strictMcpConfig',
] as const satisfies readonly (keyof AgentProcessRequest)[];

/**
 * The keys that decide where a transcript goes: a third class again, and the reason is not the
 * other two lists' reason.
 *
 * These are a confidentiality and egress surface. The streaming keys widen what this host observes
 * about its own session. The tool-surface keys widen what the agent may do, and are covered because
 * the gate has no matcher. These do neither: they hand a live object every message the agent saw,
 * and a store is by definition somewhere else. Filing them under "it only selects what is emitted"
 * would put a false sentence inside the constant whose entire job is to make the reason checkable.
 *
 * Nor are they shadowing lanes. The closed lanes share one property: they can answer a permission
 * before the gate does. A store answers nothing and is never consulted about whether a tool runs.
 *
 * What makes them safe is that a destination cannot be named from off-box, and it is structural
 * rather than enforced: `SessionStore` is an object with methods, so it has no JSON representation
 * and cannot arrive over the link. The only code that can supply one is the code that composes this
 * host. That is the same shape of argument as the gate's no-matcher coverage (a property of what
 * the type is, not of a check somebody remembered to write) and it is pinned by
 * pins/persistence-egress.test.ts.
 *
 * If a store ever becomes constructible from data (a URL, a connection string, a descriptor the
 * host resolves into a client), this classification stops being true, and these become the first
 * way a transcript can be sent somewhere the operator did not choose. That sentence is why this list
 * is data instead of a decision somebody made once.
 */
export const PERSISTENCE_OPTION_KEYS = [
  'sessionStore',
  'sessionStoreFlush',
] as const satisfies readonly (keyof AgentProcessRequest)[];

/**
 * The keys that choose which agent runs and what it is told at the start: a fourth class, and its
 * reason is not any of the other three's.
 *
 * These were absent, not narrowed, and that is the whole classification. `model` and
 * `systemPrompt` were simply not in this type, so nothing was ever protecting them; there was no
 * decision to reverse, only a capability nobody had wired. The nine `SHADOWING_LANES` are the
 * opposite case: each was considered and closed. Opening a gap and re-opening a closed lane look
 * identical in a diff, and this list is how they stop looking identical.
 *
 * Neither appears in any permission evaluation path. They do not pre-answer a call, do not
 * redirect a tool name, do not load a rule file and are never consulted about whether a tool runs,
 * which is exactly the property the closed lanes share and these do not. What they change is which
 * weights answer and what standing instructions those weights start with.
 *
 * The cost, because a widening with no stated cost is a widening nobody checked: a controller that
 * can set a system prompt can give the agent standing instructions this host will never see the
 * effect of, since the SDK's init message does not report one. The gate still decides every tool
 * call, so the boundary is unmoved, but "the host can state what this agent was told" is not a
 * property this package has; `AgentInitFacts` is where that can be verified.
 *
 * The pin asserts every member is composable and is none of the nine, exactly as the other lists
 * do.
 */
export const AGENT_SELECTION_OPTION_KEYS = [
  'model',
  'systemPrompt',
] as const satisfies readonly (keyof AgentProcessRequest)[];

/**
 * The CLI-parity keys, and the list that re-opens a closed lane on purpose. `effort` was absent (a
 * gap, like `model`), and so was `autoCompactWindow`, which a person sets in the CLI with `/autocompact`. `permissionMode` was once a shadowing lane, considered and closed, and it is
 * opened here by name, with the reason:
 *
 *   a session through this host must expose what `claude` exposes, and bypass is a common default
 *   for an operator. The gate never depended on the mode: `PreToolUse` fires under every mode, so
 *   the boundary set is still held under `bypassPermissions`. What the mode changes is the CLI's
 *   own prompt flow, which this host's gate already answers.
 *
 * The SDK enters `bypassPermissions` only with `allowDangerouslySkipPermissions` set, so
 * `composeOptions` sets that flag exactly when the requested mode is bypass, and never otherwise:
 * the flag permits the mode, it does not choose it, and nothing else in the package sets it. A switch
 * into bypass mid-session from a session started in another mode meets the SDK without the flag.
 *
 * The other nine stay closed: they are rule files and pre-answers, which is a different thing from a
 * posture chosen in the open. Pinned by `pins/permission-config.test.ts`.
 */
export const CLI_PARITY_OPTION_KEYS = [
  'effort',
  'permissionMode',
  'autoCompactWindow',
] as const satisfies readonly (keyof AgentProcessRequest)[];

/**
 * A started agent process, in this package's terms. `M` is what its runtime emits: the SDK's messages
 * for Claude, `CodexMessage` for Codex.
 */
export interface AgentProcess<M = SDKMessage> {
  /**
   * Everything the agent emits, in order. One consumer.
   *
   * This is a narrowing wrapper, not the SDK's `Query`, and that is load-bearing. `query()`
   * returns an object that IS an async generator AND carries `setPermissionMode`,
   * `applyFlagSettings`, `setMcpServers`, `setMcpPermissionModeOverride` and `updateSettings` — five
   * calls that change permission outcomes mid-session, or the settings files permission rules are
   * read from, after any construction-time check has run. Handing that object out under an
   * `AsyncGenerator` annotation hides them from the compiler and from nobody else: one cast, or any
   * plain JavaScript, reaches all five. So it is wrapped rather than annotated, and
   * "the composed options cannot ship a shadowing setting" stays true without the words "unless you
   * cast" attached to it.
   *
   * Where a mid-session control goes instead: a named method on this handle, beside `prompt`,
   * `interrupt` and `close`. Never by widening this property back to the `Query`, and never by
   * casting it; the point is that one file decides which of the SDK's controls this package
   * offers.
   */
  readonly messages: AsyncGenerator<M, void>;
  /** Queue a turn. Returns false once the process is closed. */
  prompt(text: string): boolean;
  /** Stop the current turn in band, leaving the session alive. */
  interrupt(): Promise<void>;
  /**
   * The named mid-session controls this package offers (the doc above says where they go): the
   * four members of `session_configure`, each an SDK control behind a method. `setPermissionMode`
   * is here deliberately: the one permission mutator that is a posture, reached only from the wire
   * through `readSessionConfigure`. `setEffort` reaches a second, `applyFlagSettings`, with the one
   * key `effortLevel` and nothing beside it, so none of that call's permission keys can ride along;
   * the other three stay unreachable.
   */
  setModel(model: string | null): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setThinking(thinking: ThinkingConfig): Promise<void>;
  /** In the runtime's own word; a word the runtime does not take is refused by name. */
  setEffort(level: string): Promise<void>;
  /**
   * The agent's initialize answer to whether every plugin it was started with loaded. Null when none
   * were listed, when there was no answer, or when the CLI predates the field. Claude Code 2.1.284
   * answered true with a missing directory in the list, so it is the agent's word and not a per-plugin
   * receipt: the init message's `plugin_errors` names each one that did not load. A read, not a
   * control, so it sits here without widening what the handle can change.
   */
  pluginsApplied(): Promise<boolean | null>;
  /**
   * What the open is waiting on, and how long it has run, while it is under way: said when the session's
   * start window ends first. Null once the open is over, and absent on a process that does not say.
   */
  openStep?(): string | null;
  /** End the process and release everything it holds. Idempotent. */
  close(): void;
}

/**
 * Facts the agent states about itself at start, lifted out of the SDK's init message.
 *
 * This is the per-spawn version receipt, and its shape is why it cannot rot: `cliVersion` arrives
 * on the session's own stream, so there is no place to cache it even by accident. The CLI can
 * auto-update underneath a long-running host, and a value read once at startup would then be a
 * confident lie on every later session — which is the failure this receipt exists to catch.
 *
 * Absent is `null`, never an omitted property: this record is destined for the wire, where JSON has
 * no `undefined` and an optional field makes "not reported" and "reported as unset" the same thing.
 */
export interface AgentInitFacts {
  readonly sessionId: string;
  readonly cliVersion: string;
  readonly cwd: string;
  readonly model: string;
  readonly permissionMode: string;
  /**
   * Where the agent's API key came from, verbatim: `none` on a claude.ai sign-in, a bearer token or a
   * third-party provider (`oauth` is a legacy value current CLIs never send). Provenance, never
   * proof of sign-in: a fully authenticated session reads `none`.
   */
  readonly apiKeySource: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly plugins: readonly AgentPluginFact[];
  readonly capabilities: readonly string[];
  /**
   * The MCP servers this agent actually connected to, and what happened to each.
   *
   * The agent reports this on the init message. Without it, "did my server register?" is answered
   * by inferring it from tool names, which cannot tell a server that failed to connect from one that
   * connected and exposed no tools, and an HTTP or stdio server, unlike an in-process one, can fail
   * to connect. With it, the answer is the agent's own word, per server, by name and status.
   *
   * The status string is carried verbatim and never interpreted here. It is the agent's vocabulary,
   * not this package's, and mapping it onto this package's words would be a second translation
   * site, the thing `state/observer.ts` exists to be the only one of.
   */
  readonly mcpServers: readonly AgentMcpServerFact[];
}

/** One MCP server as the agent reported it at start. `status` is the SDK's word, carried as-is. */
export interface AgentMcpServerFact {
  readonly name: string;
  readonly status: string;
}

export interface AgentPluginFact {
  readonly name: string;
  readonly path: string;
  readonly version: string | null;
}

/**
 * The init message's facts, or null for every other message.
 *
 * Reading it here rather than above the seam keeps the SDK's message union on this side; the layer
 * above branches on a plain record.
 */
export function readInitFacts(message: SDKMessage): AgentInitFacts | null {
  if (message.type !== 'system' || message.subtype !== 'init') return null;
  return {
    sessionId: message.session_id,
    cliVersion: message.claude_code_version,
    cwd: message.cwd,
    model: message.model,
    permissionMode: message.permissionMode,
    apiKeySource: message.apiKeySource,
    tools: message.tools,
    skills: message.skills,
    // Guarded for the same reason as `mcp_servers` below: `plugins` is declared required and read
    // with `.map(…)`, the identical shape, the identical runtime-wins argument, the identical
    // `TypeError`. Every member of this class is guarded, not only the one observed failing.
    plugins: (message.plugins ?? []).map((plugin) => ({
      name: plugin.name,
      path: plugin.path,
      version: plugin.version ?? null,
    })),
    capabilities: message.capabilities ?? [],
    // Guarded though the type says required. `mcp_servers` is declared non-optional on the init
    // message, so `message.mcp_servers.map(…)` typechecks, and this package's rule is that the
    // runtime wins over the types. An init message without the field would throw a TypeError inside
    // `readInitFacts`, and the pump's own catch would convert the throw into `process_failed`: the
    // session ends, and the reader's bug is reported as the agent process dying. `capabilities` one
    // line up is guarded for the same reason, and it at least has `?` in the type as a warning.
    //
    // The cost of an unguarded read is misattribution, not silence. This read has exactly one
    // caller, `HostedSession.#pump`, which calls it before and outside the per-listener try/catch,
    // so nothing swallows it: the enclosing catch finishes the session as `process_failed`, closes
    // the process, releases the registry entry, refuses every `whenLive` waiter and puts a
    // transition to `ended` on the wire. `state/observer.ts` contains no catch at all, so no
    // observer wrapper can eat the throw.
    mcpServers: (message.mcp_servers ?? []).map((server) => ({ name: server.name, status: server.status })),
  };
}

/**
 * The message stream, and ONLY the message stream.
 *
 * `return` and `throw` are delegated, not just `next`. `for await…of` calls `iterator.return()`
 * when the loop leaves early — a `break`, a `return`, or a throw inside the body — and that call is
 * what lets the underlying query release the subprocess. A wrapper implementing only `next` would
 * swallow it, leaking a session per abandoned loop with no error, no log and nothing null: exactly
 * the silent-loss shape this package is built against. Pinned by agent-process.test.ts.
 *
 * Exported for that pin. It is not part of the package's public surface.
 */
export function messagesOf(source: AsyncGenerator<SDKMessage, void>): AsyncGenerator<SDKMessage, void> {
  return {
    next: (...args) => source.next(...args),
    return: (value) => source.return(value),
    throw: (error) => source.throw(error),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as AsyncGenerator<SDKMessage, void>;
}

/**
 * What the host decides for every agent process it starts, beside what a session asks for. A session's
 * request is the closed set a caller may compose; this is the operator's own posture, which no session
 * names and no frame carries.
 */
export interface AgentProcessPosture {
  /**
   * Ask the agent for its subagents' progress summaries: a running subagent states what it is doing about
   * every 30 seconds, and the summary rides its task's entry in the tasks fact. Each summary is one more
   * model call, on the subagent's own model and prompt cache, so it is the operator's to turn off.
   */
  readonly agentProgressSummaries: boolean;
}

/** The posture a host starts with when its operator set nothing: summaries on. */
export const DEFAULT_AGENT_PROCESS_POSTURE: AgentProcessPosture = { agentProgressSummaries: true };

/**
 * The one settings object this host composes, whole. Four keys, and no request reaches a fifth.
 *
 * - `crossSessionInbound`: a message another session on this machine sends is refused, whatever this
 *   session's mode. This host's own prompts arrive on stdin and are not that lane.
 * - `autoCompactWindow`, only when the session was asked for with one: how large its conversation may grow
 *   before the agent compacts it. Stated here it outranks every settings file, so a session asked for with
 *   one size runs at it on any machine.
 * - `idleCompaction: false`, only beside a stated size. Left on, the agent also compacts a long conversation
 *   that sits idle, or as it resumes after its prompt cache expired, however far below the size it is; a
 *   session asked for with a size is compacted at that size and not before.
 * - `env`, only beside a stated size, and only the one variable the agent reads that size from ahead of
 *   every setting. A settings file's own `env` block can set it, and this one outranks them all; every other
 *   variable a file sets stays in force.
 *
 * Pure, so what it composes can be checked. Exported for that, and for the pin that holds its keys to
 * these four; not on the public surface.
 */
export function claudeSettings(autoCompactWindow: number | null): {
  crossSessionInbound: typeof CROSS_SESSION_INBOUND;
  autoCompactWindow?: number;
  idleCompaction?: false;
  env?: { readonly CLAUDE_CODE_AUTO_COMPACT_WINDOW: string };
} {
  return {
    crossSessionInbound: CROSS_SESSION_INBOUND,
    ...(autoCompactWindow === null
      ? {}
      : {
          autoCompactWindow,
          idleCompaction: false as const,
          env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactWindow) },
        }),
  };
}

/**
 * The SDK's `Options` for one request under the host's posture, and nothing else.
 *
 * Pure, so what a session starts with can be checked without starting one. Exported for that;
 * `startAgentProcess` is its only caller, and it is not part of the package's public surface.
 */
export function composeOptions(
  request: AgentProcessRequest,
  posture: AgentProcessPosture = DEFAULT_AGENT_PROCESS_POSTURE,
): Options {
  return {
    cwd: request.cwd,
    env: request.env,
    settingSources: [...request.settingSources],
    includePartialMessages: request.includePartialMessages,
    forwardSubagentText: request.forwardSubagentText,
    ...(request.thinking === null ? {} : { thinking: request.thinking }),
    // The servers travel over stdin, never on the command line, where every process on the machine could
    // read their headers and environment: a server's credential is in one of the two. Stated rather than
    // left to the SDK's default.
    ...(request.mcpServers === null
      ? {}
      : { mcpServers: { ...request.mcpServers }, mcpServersDelivery: 'initialize' as const }),
    ...(request.strictMcpConfig === null ? {} : { strictMcpConfig: request.strictMcpConfig }),
    // A running subagent states what it is doing about every 30 seconds, and the summary rides its task's
    // entry in the tasks fact. Written on the subagent's own model and prompt cache, so each one is spend:
    // on unless the host's operator turned it off.
    agentProgressSummaries: posture.agentProgressSummaries,
    // The settings this host composes, and the only ones (`claudeSettings`); `SHADOWING_LANES` stays
    // closed to callers. Over stdin, like the servers, and the session ends if the agent does not confirm
    // them, so none runs without the refusal the first one states.
    settings: claudeSettings(request.autoCompactWindow),
    settingsDelivery: 'initialize',
    // `persistSession` is deliberately never composed: the mirror runs after the local write, so a
    // store cannot be combined with local persistence off. Leaving the SDK's default in place is
    // what makes that combination unbuildable here rather than merely undocumented.
    ...(request.sessionStore === null ? {} : { sessionStore: request.sessionStore }),
    ...(request.sessionStoreFlush === null ? {} : { sessionStoreFlush: request.sessionStoreFlush }),
    // The plugin list travels over stdin, not as one `--plugin-dir` flag per plugin: Windows refuses
    // a command line over 32,767 characters, and a host with several plugin directories reaches it.
    // Asked for only when there are plugins, because it needs a CLI of 2.1.261 or later, which the
    // bundled one is and a custom `spawn` may not run.
    ...(request.plugins === null
      ? {}
      : request.plugins.length === 0
        ? { plugins: [] }
        : { plugins: [...request.plugins], pluginDelivery: 'initialize' as const }),
    ...(request.hooks === null ? {} : { hooks: request.hooks }),
    ...(request.resume === null ? {} : { resume: request.resume, forkSession: request.fork }),
    ...(request.onStderr === null ? {} : { stderr: request.onStderr }),
    ...(request.spawn === null ? {} : { spawnClaudeCodeProcess: request.spawn }),
    // Omitted rather than passed as null when unset, like every other optional above: the SDK reads
    // an absent key as "use the default" and a present-but-null one as a value it must interpret.
    ...(request.model === null ? {} : { model: request.model }),
    ...(request.systemPrompt === null ? {} : { systemPrompt: claudeSystemPrompt(request.systemPrompt) }),
    ...(request.effort === null ? {} : { effort: claudeEffort(request.effort) }),
    ...(request.permissionMode === null ? {} : { permissionMode: request.permissionMode }),
    // The SDK enters bypass only with this flag set. Set exactly when bypass is the mode asked for:
    // it permits that mode and chooses nothing (see `CLI_PARITY_OPTION_KEYS`).
    ...(isBypassMode(request.permissionMode) ? { allowDangerouslySkipPermissions: true } : {}),
  };
}

/**
 * The cap the live thinking setter sends to turn thinking on. On the current models the SDK reads
 * any positive cap as adaptive, 0 as disabled and null as "clear the limit", and a cleared limit
 * does not turn thinking back on: after a disabled start, Opus 5.5, Fable 5.1 and Sonnet 5.5 came
 * back to thinking prose on a positive cap and never on null (Claude Code 2.1.284,
 * `agent-controls.live.test.ts`). A model that still takes a fixed budget reads it as one.
 */
export const THINKING_ON_CAP = 8_000;

/**
 * What the SDK's live thinking setter is sent for one wire value: the token cap, and the display
 * when one was asked for. The setter is deprecated in favour of the start-time option and is on/off
 * on the current models. Only `adaptive` and `disabled` arrive here; the wire reader refuses a fixed
 * budget, which Opus 4.7 and later, Sonnet 5 and later and Fable 5 and later reject with a 400. The
 * display rides along when asked, because the models' default (`omitted`) streams thinking blocks
 * with empty text, the "no thinking" an operator sees while paying for it. Omitted, the session's
 * own display stands.
 *
 * Pure, so the choice is checkable without a process. Exported for that; not on the public surface.
 */
export function thinkingControl(thinking: ThinkingConfig): {
  readonly cap: number;
  readonly display: Parameters<Query['setMaxThinkingTokens']>[1];
} {
  if (thinking.type === 'disabled') return { cap: 0, display: undefined };
  return { cap: THINKING_ON_CAP, display: thinking.display };
}

/**
 * Why a mode change did not take, or null when it did. The agent answers with the mode now in effect, which
 * can be another than the one asked for; that is a refusal, because a caller told otherwise would show a
 * posture the session does not have. An agent that names no mode answered as it always has, by not
 * rejecting.
 *
 * Pure, so the reading is checkable without a process. Exported for that; not on the public surface.
 */
export function permissionModeProblem(
  asked: PermissionMode,
  answer: { readonly mode?: PermissionMode } | undefined,
): string | null {
  const inEffect = answer?.mode;
  return inEffect === undefined || inEffect === asked
    ? null
    : `the agent is in ${inEffect}; it did not take ${asked}`;
}

/** Start an agent process under the host's posture. The subprocess exists when this returns. */
export function startAgentProcess(
  request: AgentProcessRequest,
  posture: AgentProcessPosture = DEFAULT_AGENT_PROCESS_POSTURE,
): AgentProcess {
  return startAgentProcessWith(query, request, posture);
}

/** `startAgentProcess` over a supplied starter. Exported for its tests; not on the public surface. */
export function startAgentProcessWith(
  start: typeof query,
  request: AgentProcessRequest,
  posture: AgentProcessPosture = DEFAULT_AGENT_PROCESS_POSTURE,
): AgentProcess {
  // The live prompt queue's bound. Turns the agent has not consumed wait here; a controller that
  // sends past it is refused `prompt-queue-full` and the session is untouched.
  const input = new AsyncQueue<SDKUserMessage>(MAX_PENDING_PROMPTS);

  const running: Query = start({ prompt: input, options: composeOptions(request, posture) });
  let closed = false;

  return {
    messages: messagesOf(running),
    prompt(text: string): boolean {
      if (closed) return false;
      // `session_id` and `uuid` are optional on this type and deliberately left off: the agent
      // stamps its own. Sending an empty string would be a PRESENT id that is blank, which is a
      // different and worse thing than an absent one.
      const message: SDKUserMessage = {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      };
      return input.push(message);
    },
    async interrupt(): Promise<void> {
      if (closed) return;
      // The SDK's receipt names which queued messages survived the interrupt. Not surfaced here:
      // acting on it needs the turn model, which belongs to the layer that owns turns.
      await running.interrupt();
    },
    async setModel(model: string | null): Promise<void> {
      if (closed) return;
      // `undefined`, never null: the SDK reads undefined as "the default" and null as a model named null.
      await running.setModel(model ?? undefined);
    },
    async setPermissionMode(mode: PermissionMode): Promise<void> {
      if (closed) return;
      const problem = permissionModeProblem(mode, await running.setPermissionMode(mode));
      if (problem !== null) throw new Error(problem);
    },
    async setThinking(thinking: ThinkingConfig): Promise<void> {
      if (closed) return;
      const control = thinkingControl(thinking);
      await running.setMaxThinkingTokens(control.cap, control.display);
    },
    async setEffort(level: string): Promise<void> {
      if (closed) return;
      const checked = claudeEffort(level);
      // The flag-settings call carries permission rules and a mode among its keys. This literal has
      // the one key, and the permission pin allows this call only in this shape, in this file.
      await running.applyFlagSettings({ effortLevel: checked });
    },
    async pluginsApplied(): Promise<boolean | null> {
      // The agent's own answer to its initialize request, cached by the SDK. Never a throw: a
      // process that did not initialize has no answer to give, and null says exactly that.
      try {
        return (await running.initializationResult()).plugins_applied ?? null;
      } catch {
        return null;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      input.end();
      running.close();
    },
  };
}

/** What reading the agent's catalog produced: the agent's versions and models, or why there are none. */
export type AgentCatalog =
  { readonly ok: true; readonly agent: HostAgent } | { readonly ok: false; readonly detail: string };

export interface AgentCatalogOptions {
  /**
   * The environment the agent starts in. Pass the one sessions get (`composeSpawnEnv` over the
   * host's own), so the read signs in as a session does and is offered the models a session is.
   */
  readonly env: Record<string, string>;
  /** Absolute. Where the agent starts. Nothing there is read: no settings tier is loaded. */
  readonly cwd: string;
  /** How long the agent has to answer before the read gives up and closes it. */
  readonly timeoutMs: number;
}

/** The part of a started query the catalog read uses. `query()` returns one; a test supplies its own. */
export interface CatalogQuery {
  initializationResult(): Promise<{ readonly models?: readonly ModelInfo[] }>;
  close(): void;
}

/** How the catalog read starts its query: `query` itself, unless a test stands in. */
export type StartCatalogQuery = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) => CatalogQuery;

/**
 * Read the agent's versions and model catalog without calling a model.
 *
 * The agent starts with a prompt stream that never yields, so no turn begins and no model is called:
 * its answer to the SDK's initialize request, which lists the models, is all that is read. No
 * settings tier and no MCP server is loaded, and the session is not persisted, so the read leaves no
 * transcript. The versions are the installed SDK's, from its manifest (`agentSdkFacts`).
 *
 * The process is closed exactly once on every path: an answer, a failure and the timeout. Never
 * throws; a failure is a reading that says what failed.
 */
export function readAgentCatalog(options: AgentCatalogOptions): Promise<AgentCatalog> {
  return readAgentCatalogWith(query, options);
}

/** `readAgentCatalog` over a supplied starter. Exported for its tests; not on the public surface. */
export async function readAgentCatalogWith(
  start: StartCatalogQuery,
  options: AgentCatalogOptions,
): Promise<AgentCatalog> {
  const facts = agentSdkFacts();
  if (facts === null) return { ok: false, detail: "the installed agent SDK's manifest could not be read" };
  if (!isAbsolutePath(options.cwd)) {
    return {
      ok: false,
      detail: `the catalog read needs an absolute directory to start in, not '${options.cwd}'`,
    };
  }

  const input = new AsyncQueue<SDKUserMessage>(1);
  let running: CatalogQuery;
  try {
    running = start({
      prompt: input,
      // `persistSession` is off here and nowhere else: this is not a session, it has no store, and
      // a transcript of a read that sent nothing would be a file about nothing.
      options: {
        cwd: options.cwd,
        env: options.env,
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
      },
    });
  } catch (error) {
    input.end();
    return { ok: false, detail: `the agent did not start: ${describeFailure(error)}` };
  }

  const answered = (async (): Promise<AgentCatalog> => {
    try {
      const result = await running.initializationResult();
      return {
        ok: true,
        agent: {
          claudeCodeVersion: facts.claudeCodeVersion,
          sdkVersion: facts.sdkVersion,
          models: (result.models ?? []).map(hostModelOf),
        },
      };
    } catch (error) {
      return { ok: false, detail: `the agent's answer to initialize failed: ${describeFailure(error)}` };
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<AgentCatalog>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, detail: `the agent did not answer within ${options.timeoutMs}ms` }),
      options.timeoutMs,
    );
  });

  try {
    return await Promise.race([answered, timedOut]);
  } finally {
    clearTimeout(timer);
    input.end();
    try {
      running.close();
    } catch {
      // The reading is already decided; a close that throws has nothing to add to it.
    }
  }
}

/** One model as the wire carries it: every member the agent may leave out is null, never absent. */
function hostModelOf(model: ModelInfo): HostModel {
  return {
    value: model.value,
    resolvedModel: model.resolvedModel ?? null,
    displayName: model.displayName,
    // Declared required and read guarded: the runtime wins over the types, and null says "not given".
    description: model.description ?? null,
    supportedEffortLevels: [...(model.supportedEffortLevels ?? [])],
    supportsFastMode: model.supportsFastMode ?? null,
    supportsAutoMode: model.supportsAutoMode ?? null,
    supportsAdaptiveThinking: model.supportsAdaptiveThinking ?? null,
  };
}
