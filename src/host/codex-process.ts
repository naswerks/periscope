/**
 * A Codex session's process: one `codex app-server` per session, driven over the stdio JSON-RPC
 * transport, presented to the session as an `AgentProcess` whose messages are `CodexMessage`s.
 *
 * One process per session, so the skill roots and the session flags are per session and closing
 * stdin ends exactly one session. What it holds to:
 *
 * - **The opening.** `initialize` (no experimental API; the declined stable notifications opted out),
 *   the version the `userAgent` names held to the pin and the `codexHome` it answers held to the
 *   configured home, then `initialized`, the model catalog, and the thread: `thread/start`, or
 *   `thread/resume` / `thread/fork` for a resume. No request names a working directory: the
 *   app-server runs in the session's worktree, so Codex takes that as its cwd and never records the
 *   project as trusted, which keeps the repository's own `.codex/` layer closed and still loads its
 *   `AGENTS.md`. Then the skills and the MCP servers, and only then what arrived meanwhile, in arrival
 *   order: the receipt is built before the thread's `ready`. The session's plugin directories are
 *   handed over before the thread opens (`skills/extraRoots/set`), so its first turn sees their
 *   skills; a refused call ends the open by name (`plugins-undeliverable`). Its MCP servers ride the
 *   thread's own config (`codexMcpConfig`), never the command line.
 * - **Queue semantics.** A `turn/start` while a turn is running steers that turn, so a prompt is held
 *   here, in order, up to `MAX_PENDING_PROMPTS`, and sent only once no turn is running or starting.
 *   An interrupt stops the running turn; held prompts stay held and run after it.
 * - **Setters apply at the next turn.** The model, the permission mode, the effort and thinking are
 *   held and sent on the next `turn/start`; thinking off is effort `none`, where the model lists it.
 * - **The gate, when the session has one.** Its channel listening and periscope's hook trusted over
 *   the wire before the thread opens, and listed again after (`codex-hook-not-active` otherwise); every
 *   request from the server answered by the session's gate; every notification told to it first.
 * - **Every request from the server is answered, fail closed.** With no gate, a command or a patch is
 *   declined, a permission widening gets an empty grant for the turn, an elicitation is declined, a
 *   question for the user gets no answers, anything else is `-32601`. Never a session-wide grant,
 *   never an amendment, and never `thread/shellCommand` or `command/exec`, which run a string with full
 *   access.
 */
import type { JsonObject } from '../control/frames.js';
import { AsyncQueue } from '../core/async-queue.js';
import type { Refusal } from '../core/refusal.js';
import type { Result } from '../core/result.js';
import type { AgentInitFacts, AgentProcess, AgentProcessRequest, ThinkingConfig } from './agent-process.js';
import { MAX_PENDING_PROMPTS, isRuntimeDefaultPrompt } from './agent-process.js';
import { CODEX_PINNED_VERSION, codexCommand, codexVersionProblem, userAgentVersion } from './codex-binary.js';
import type { CodexEndpointRoute } from './codex-endpoints.js';
import { codexEndpointExcludes, codexProviderConfig } from './codex-endpoints.js';
import { codexAppServerArgs, codexSandboxPolicy, codexSessionFlags, samePath } from './codex-home.js';
import type { CodexSessionGate, SpawnDegrade } from './codex-gate.js';
import type { CodexHookLines, CodexHookState } from './codex-hook.js';
import { codexHookLines, hookTrustWrite, readHookListing, serializeHookTrust } from './codex-hook.js';
import { codexMcpConfig } from './codex-mcp.js';
import { CODEX_NAMES } from './codex-names.js';
import { codexSkillRoots } from './codex-pack.js';
import type { CodexMessage } from './codex-wire.js';
import {
  CodexModel,
  InitializeResponse,
  ModelListResponse,
  ThreadOpenResponse,
  TurnStartResponse,
  parsed,
} from './codex-wire.js';
import { CODEX_COVERAGE } from '../state/codex-coverage.js';
import { CODEX_RUNTIME, openBudgetFor } from '../sessions/runtimes.js';
import { codexServerRequestAnswer } from './codex-answers.js';
import { OpenBudget } from './open-budget.js';
import type { RpcAnswer, RpcId, SpawnChild, StdioRpcPeer } from './stdio-rpc.js';
import { startStdioRpc } from './stdio-rpc.js';
import type { CodexPermissionMode } from './wire-request.js';
import {
  CODEX_APPROVALS_REVIEWER,
  CODEX_MODE_MAP,
  CODEX_PERMISSION_MODES,
  isCodexPermissionMode,
} from './wire-request.js';

/** How long the opening requests may take: `initialize` and the queries around the thread. */
export const CODEX_HANDSHAKE_DEADLINE_MS = 20_000;
/**
 * How long the open may take in all, from `initialize` to the thread's server list: 50 seconds, ten below
 * Codex's start window. Each step is given what is left of it, at most its own bound, and opening the
 * thread, which on a cold start loads the config, the skills and the MCP servers, takes what is left. An
 * open slower than this ends naming the step it was on.
 */
export const CODEX_OPEN_DEADLINE_MS = openBudgetFor(CODEX_RUNTIME);
/** How long a turn's start or its interrupt may take to be answered. */
export const CODEX_TURN_DEADLINE_MS = 30_000;
/** The longest prompt Codex takes, in characters. */
export const CODEX_MAX_INPUT_CHARS = 1_048_576;
/** The variable that names a Codex process's home: set on the app-server, kept from the agent's shell. */
export const CODEX_HOME_VARIABLE = 'CODEX_HOME';
/** How many times the hook listing is read after the trust write, while Codex reloads its config. */
const HOOK_TRUST_ATTEMPTS = 5;
/** The wait between those reads. */
const HOOK_TRUST_RETRY_MS = 200;
/** The most model-catalog pages read: a catalog past this many pages is read no further. */
const MODEL_LIST_PAGES = 16;

/** The deltas a session that asked for no partial messages opts out of. */
const DELTA_METHODS = [
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
];

/** What a Codex runtime is configured with, beside each session's own request. */
export interface CodexRuntimeConfig {
  /** `PERISCOPE_CODEX_BIN`: the native binary, or the npm launcher. */
  readonly binary: string;
  /** `PERISCOPE_CODEX_HOME`: the runner-owned home, already created. */
  readonly home: string;
  /** This package's version, as the client's version at `initialize`. */
  readonly clientVersion: string;
  /** How the app-server child is started; the default starts the binary with no shell. */
  readonly spawn?: SpawnChild;
  readonly killTree?: (pid: number) => Promise<void>;
  readonly closeGraceMs?: number;
  /** How long the open may take in all. Defaults to `CODEX_OPEN_DEADLINE_MS`. */
  readonly openDeadlineMs?: number;
  /** The operator's model endpoints a Codex session may open on (`codexEndpointRoutes`). */
  readonly endpoints?: readonly CodexEndpointRoute[];
  /**
   * Periscope's hook as this host installed it at start, and its probe. Absent, a gated session still
   * holds Codex to the hook's lines for this home and trusts it over the wire, with no probe.
   */
  readonly hook?: CodexHookState;
}

/** The stable notifications a Codex session opts out of: every declined row a stable connection receives. */
export function codexOptOuts(includePartialMessages: boolean): string[] {
  const experimental = new Set(
    CODEX_NAMES.notifications.filter((entry) => entry.experimental).map((entry) => entry.method),
  );
  const declined = Object.entries(CODEX_COVERAGE.notifications)
    .filter(([method, row]) => row.handling === 'declined' && !experimental.has(method))
    .map(([method]) => method);
  return includePartialMessages ? declined : [...declined, ...DELTA_METHODS];
}

/** The init facts a Codex session goes live on: the answer that opened its thread. */
export function codexInitFacts(message: CodexMessage): AgentInitFacts | null {
  if (message.kind !== 'answer') return null;
  if (
    message.method !== 'thread/start' &&
    message.method !== 'thread/resume' &&
    message.method !== 'thread/fork'
  ) {
    return null;
  }
  const opened = parsed(ThreadOpenResponse, message.result);
  if (opened === null) return null;
  return {
    sessionId: opened.thread.id,
    cliVersion: opened.thread.cliVersion ?? CODEX_PINNED_VERSION,
    cwd: opened.cwd ?? '',
    model: opened.model,
    permissionMode: typeof opened.approvalPolicy === 'string' ? opened.approvalPolicy : '',
    apiKeySource: 'none',
    tools: [],
    skills: [],
    plugins: [],
    capabilities: [],
    mcpServers: [],
  };
}

/** Why `request` cannot run on Codex, or null. In-process members with no Codex meaning are refused, never dropped. */
export function codexRequestProblem(request: AgentProcessRequest): string | null {
  if (request.hooks !== null) return 'hooks: in-process Claude hook callbacks have no Codex meaning';
  if (request.sessionStore !== null) return 'sessionStore: Codex keeps its own rollouts in its home';
  if (request.sessionStoreFlush !== null)
    return 'sessionStoreFlush: Codex keeps its own rollouts in its home';
  if (request.spawn !== null) {
    return "spawn: the agent SDK's spawner returns no pid and no stderr, so the child's tree could not be ended";
  }
  if (request.settingSources.length > 0)
    return "settingSources: Claude's settings tiers; Codex's are its home's";
  if (request.autoCompactWindow !== null) return 'autoCompactWindow: Codex compacts at a size of its own';
  if (request.forwardSubagentText)
    return 'forwardSubagentText: a Codex sub-agent runs on a thread of its own';
  const mode = request.permissionMode;
  if (mode !== null && !isCodexPermissionMode(mode)) {
    return `permissionMode ${mode}: Codex takes ${CODEX_PERMISSION_MODES.join(', ')}`;
  }
  const prompt = request.systemPrompt;
  if (prompt !== null && typeof prompt !== 'string' && !isRuntimeDefaultPrompt(prompt)) {
    return 'systemPrompt: Codex takes a string, which replaces its base instructions, or the runtime-default preset';
  }
  return null;
}

interface Held {
  model: string | null;
  mode: CodexPermissionMode | null;
  effort: string | null;
}

/** Start one Codex session's app-server. Never throws: what cannot run ends the session by name. */
export function startCodexProcess(
  request: AgentProcessRequest,
  runtime: CodexRuntimeConfig,
  degrade: (detail: string) => void = () => undefined,
  endpoint: string | null = null,
  gate: CodexSessionGate | null = null,
  writeRoots: readonly string[] = [],
): AgentProcess<CodexMessage> {
  const output = new AsyncQueue<CodexMessage>();
  let failure: Error | null = null;
  let closed = false;
  let opened = false;
  const arrived: CodexMessage[] = [];
  const held: string[] = [];
  const pending: Held = { model: null, mode: null, effort: null };
  let thread: string | null = null;
  let model: string | null = request.model;
  let effort: string | null = request.effort;
  let effortBeforeThinkingOff: string | null = null;
  let turn: string | null = null;
  let starting = false;
  let interruptWhenStarted = false;
  const settled = new Set<string>();
  const efforts = new Map<string, readonly string[]>();
  /** The catalog's default model: what a thread naming none opens on. */
  let catalogDefault: string | null = null;
  // The open's budget, from its start until it opened or ended; each request it makes is given what is left.
  let budget: OpenBudget | null = null;
  let resolvePlugins: (applied: boolean | null) => void = () => undefined;
  const plugins = new Promise<boolean | null>((settle) => {
    resolvePlugins = settle;
  });

  const fail = (detail: string): void => {
    budget?.finish();
    if (failure === null) failure = new Error(detail);
    resolvePlugins(null);
    void shutDown();
  };

  const emit = (message: CodexMessage): void => {
    if (opened) output.push(message);
    else arrived.push(message);
  };

  // The endpoint the session opens on, as this host routes it; its variables are kept from the shell.
  const route =
    endpoint === null ? null : ((runtime.endpoints ?? []).find((one) => one.name === endpoint) ?? null);
  const unrouted =
    endpoint !== null && route === null
      ? `endpoint-unknown: ${endpoint} is not one this Codex runtime routes`
      : null;
  const problem = codexRequestProblem(request);
  const mode: CodexPermissionMode =
    request.permissionMode !== null && isCodexPermissionMode(request.permissionMode)
      ? request.permissionMode
      : CODEX_PERMISSION_MODES[0];
  // The endpoint's variables and the hook's ride the app-server's environment; neither reaches its shell.
  // Nor does the runner's home: its value names the directory the sign-in files sit in.
  const excluded = [
    ...(route === null ? [] : codexEndpointExcludes(route)),
    ...(gate?.excludedVariables ?? []),
    CODEX_HOME_VARIABLE,
  ];
  const hookLines: CodexHookLines = runtime.hook?.lines ?? codexHookLines(runtime.home);
  /** How many times the session's mode has moved to one with no sandbox, for the degrade's key. */
  let unsandboxedMoves = 0;
  const command = codexCommand(
    runtime.binary,
    codexAppServerArgs(codexSessionFlags(mode, excluded, writeRoots)),
  );

  let peer: StdioRpcPeer | null = null;
  if (unrouted !== null) {
    failure = new Error(unrouted);
  } else if (problem === null) {
    const env = { ...request.env, [CODEX_HOME_VARIABLE]: runtime.home };
    gate?.spawnedWith(env);
    const started = startStdioRpc({
      command: command.command,
      args: command.args,
      cwd: request.cwd,
      env,
      onNotification: (method, params) => onNotification(method, params),
      onRequest: (method, params, id) => onRequest(method, params, id),
      onStderr: (line) => request.onStderr?.(line),
      onRefusal: (refusal: Refusal) => {
        degrade(`${refusal.reason}: ${refusal.detail}`);
        // The transport's own refusals reach the session's state lane too, once per reason: they are
        // something the session lost, and the host's log alone is not where a controller reads that.
        gate?.raise(refusal.reason, refusal.detail, 'transport');
      },
      onExit: (exit) => {
        if (!closed && failure === null) {
          failure = new Error(
            `the Codex app-server exited (${exit.error ?? (exit.signal === null ? `exit code ${String(exit.code)}` : `signal ${exit.signal}`)})`,
          );
        }
        resolvePlugins(null);
        output.end();
      },
      ...(runtime.spawn === undefined ? {} : { spawn: runtime.spawn }),
      ...(runtime.killTree === undefined ? {} : { killTree: runtime.killTree }),
      ...(runtime.closeGraceMs === undefined ? {} : { closeGraceMs: runtime.closeGraceMs }),
    });
    if (started.ok) peer = started.value;
    else failure = new Error(`${started.refusal.reason}: ${started.refusal.detail}`);
  } else {
    failure = new Error(`request-key-unsupported: ${problem}`);
  }
  if (peer === null) {
    resolvePlugins(null);
    output.end();
  }

  async function ask(
    method: string,
    params: JsonObject | null,
    deadlineMs: number,
  ): Promise<Result<JsonObject>> {
    if (peer === null)
      return { ok: false, refusal: { reason: 'rpc-request-failed', detail: `${method}: no app-server` } };
    // While the session opens, a request is given what the open has left, and one it runs out on says so.
    const spending = budget !== null && budget.open ? budget : null;
    const answered = await peer.request(
      method,
      params,
      spending === null ? deadlineMs : spending.enter(method, deadlineMs),
    );
    if (!answered.ok) {
      if (spending?.overran(answered.refusal.reason === 'rpc-request-timed-out') === true) {
        return { ok: false, refusal: { reason: 'runtime-unavailable', detail: spending.overrun(method) } };
      }
      return answered;
    }
    const result = answered.value;
    return typeof result === 'object' && result !== null && !Array.isArray(result)
      ? { ok: true, value: result }
      : { ok: true, value: {} };
  }

  function onNotification(method: string, params: JsonObject): void {
    gate?.observe(method, params);
    if (method === 'turn/started' && params['threadId'] === thread) {
      const id = (params['turn'] as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string' && !settled.has(id)) turn = id;
    }
    if (method === 'turn/completed' && params['threadId'] === thread) {
      const id = (params['turn'] as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') settled.add(id);
      turn = null;
    }
    emit({ kind: 'notification', method, params });
    if (method === 'turn/completed' && params['threadId'] === thread) next();
    if (method === 'skills/changed' && opened) void readSkills();
    // The thread is gone: nothing more can run on this process, so it ends with it.
    if (method === 'thread/closed' && params['threadId'] === thread) void shutDown();
  }

  async function onRequest(method: string, params: JsonObject, id: RpcId): Promise<RpcAnswer> {
    // With a gate the session's decider answers; without one every request is refused, as it was before
    // a gate existed for this runtime.
    const answer = gate === null ? codexServerRequestAnswer(method) : await gate.answer(method, params, id);
    const record: JsonObject =
      'result' in answer ? { result: answer.result } : { error: { ...answer.error } };
    emit({ kind: 'server_request', id, method, params, answer: record });
    return answer;
  }

  async function readSkills(): Promise<boolean> {
    const params: JsonObject = { cwds: [request.cwd], forceReload: true };
    const listed = await ask('skills/list', params, CODEX_HANDSHAKE_DEADLINE_MS);
    if (!listed.ok) degrade(`${listed.refusal.reason}: ${listed.refusal.detail}`);
    output.push({ kind: 'answer', method: 'skills/list', params, result: listed.ok ? listed.value : {} });
    if (!listed.ok) return false;
    const data = listed.value['data'];
    return (
      Array.isArray(data) &&
      data.every((entry) => {
        const errors = (entry as { errors?: unknown }).errors;
        return !Array.isArray(errors) || errors.length === 0;
      })
    );
  }

  async function open(): Promise<void> {
    budget = new OpenBudget('Codex', runtime.openDeadlineMs ?? CODEX_OPEN_DEADLINE_MS);
    const initParams: JsonObject = {
      clientInfo: { name: 'periscope', title: null, version: runtime.clientVersion },
      capabilities: {
        experimentalApi: false,
        optOutNotificationMethods: codexOptOuts(request.includePartialMessages),
      },
    };
    const initialized = await ask('initialize', initParams, CODEX_HANDSHAKE_DEADLINE_MS);
    if (!initialized.ok) return fail(`${initialized.refusal.reason}: ${initialized.refusal.detail}`);
    const answer = parsed(InitializeResponse, initialized.value);
    if (answer === null)
      return fail('rpc-request-failed: initialize answered with no userAgent or codexHome');
    const versionProblem = codexVersionProblem('the Codex app-server', userAgentVersion(answer.userAgent));
    if (versionProblem !== null) return fail(`runtime-unavailable: ${versionProblem}`);
    if (!samePath(answer.codexHome, runtime.home)) {
      return fail(
        `runtime-unavailable: the Codex app-server runs from home ${answer.codexHome}, not the configured ${runtime.home}`,
      );
    }
    output.push({ kind: 'answer', method: 'initialize', params: initParams, result: initialized.value });
    peer?.notify('initialized', {});

    // The gate, before anything else opens: its channel listening, its hook command proven, its hook
    // trusted and enabled. Without it nothing enforces the protected set on this runtime.
    let trustedHash: string | null = null;
    if (gate !== null) {
      const gated = await openGate(gate);
      if (!gated.ok) return refuseOpen(gated.refusal.detail);
      trustedHash = gated.value;
    }

    await readCatalog();
    if (closed) return;

    // The plugin directories, before the thread opens, so its first turn sees their skills. A
    // directory this host cannot hand over is left out and reported in the receipt.
    const skillRoots = codexSkillRoots((request.plugins ?? []).map((plugin) => plugin.path));
    if (skillRoots.roots.length > 0) {
      const rootParams: JsonObject = { extraRoots: [...skillRoots.roots] };
      const set = await ask('skills/extraRoots/set', rootParams, CODEX_HANDSHAKE_DEADLINE_MS);
      if (!set.ok) {
        return fail(
          `plugins-undeliverable: Codex refused the session's plugin directories (${set.refusal.reason}: ${set.refusal.detail})`,
        );
      }
      output.push({ kind: 'answer', method: 'skills/extraRoots/set', params: rootParams, result: set.value });
    }

    const attached = codexMcpConfig(request.mcpServers);
    if (!attached.ok) return fail(`${attached.refusal.reason}: ${attached.refusal.detail}`);

    const selected = request.model ?? null;
    // Thinking off at the start is the effort `none`, which only a model listing it takes.
    if (request.thinking?.type === 'disabled') {
      const target = selected ?? catalogDefault;
      const listed = target === null ? null : (efforts.get(target) ?? null);
      if (listed === null || !listed.includes('none')) {
        return fail(
          `request-key-unsupported: thinking off is effort none, which ${target ?? 'the default model'} does not list`,
        );
      }
      effort = 'none';
    }
    const flags = {
      ...codexSessionFlags(mode, excluded, writeRoots),
      ...(effort === null ? {} : { model_reasoning_effort: effort }),
      ...attached.value,
      // The window is the one of the model the thread opens on; a later switch keeps it.
      ...(route === null ? {} : codexProviderConfig(route, selected ?? catalogDefault)),
    };
    const overrides: JsonObject = {
      ...(selected === null ? {} : { model: selected }),
      ...(route === null ? {} : { modelProvider: route.key }),
      approvalPolicy: CODEX_MODE_MAP[mode].approvalPolicy,
      sandbox: CODEX_MODE_MAP[mode].sandbox,
      approvalsReviewer: CODEX_APPROVALS_REVIEWER,
      config: flags,
      ...instructions(request.systemPrompt),
    };
    const [method, params]: [string, JsonObject] =
      request.resume === null
        ? ['thread/start', { ...overrides, ephemeral: false }]
        : request.fork
          ? ['thread/fork', { threadId: request.resume, ...overrides, ephemeral: false }]
          : ['thread/resume', { threadId: request.resume, ...overrides }];
    const threadOpened = await ask(method, params, CODEX_OPEN_DEADLINE_MS);
    if (!threadOpened.ok) return fail(`${threadOpened.refusal.reason}: ${threadOpened.refusal.detail}`);
    const openAnswer = parsed(ThreadOpenResponse, threadOpened.value);
    if (openAnswer === null) return fail(`rpc-request-failed: ${method} answered with no thread`);
    if (openAnswer.cwd !== undefined && !samePath(openAnswer.cwd, request.cwd)) {
      return fail(
        `runtime-unavailable: the thread runs in ${openAnswer.cwd}, not the session's ${request.cwd}`,
      );
    }
    if (trustedHash !== null) {
      // Codex reads its hooks when the thread opens: the hook it read must still be the one trusted.
      const still = await hookAt(trustedHash);
      if (!still.ok) return refuseOpen(still.refusal.detail);
    }
    thread = openAnswer.thread.id;
    model = openAnswer.model;
    effort = openAnswer.reasoningEffort ?? effort;
    output.push({ kind: 'answer', method, params, result: threadOpened.value });

    const skillsLoaded = await readSkills();
    const mcpParams: JsonObject = { threadId: thread };
    const servers = await ask('mcpServerStatus/list', mcpParams, CODEX_HANDSHAKE_DEADLINE_MS);
    if (!servers.ok) degrade(`${servers.refusal.reason}: ${servers.refusal.detail}`);
    output.push({
      kind: 'answer',
      method: 'mcpServerStatus/list',
      params: mcpParams,
      result: servers.ok ? servers.value : {},
    });
    resolvePlugins(skillsLoaded && skillRoots.problems.length === 0);

    opened = true;
    budget?.finish();
    for (const message of arrived.splice(0)) output.push(message);
    next();
  }

  /** The open refused by name on the state lane, and ended: the session's hook is not active. */
  function refuseOpen(detail: string): void {
    gate?.raise('codex-hook-not-active', detail, 'open');
    fail(`codex-hook-not-active: ${detail}`);
  }

  function notActive(detail: string): Result<never> {
    return { ok: false, refusal: { reason: 'codex-hook-not-active', detail } };
  }

  /**
   * The gate's part of the open: the channel listening, the shim's bytes, the probe while it fails, the
   * hook trusted over the wire, and the degrades known now. Answers the trusted hook's hash.
   */
  async function openGate(sessionGate: CodexSessionGate): Promise<Result<string>> {
    const listening = await sessionGate.ready();
    if (!listening.ok) return listening;
    if (runtime.hook !== undefined) {
      const ready = await runtime.hook.ensureReady();
      if (!ready.ok) return ready;
    }
    const trusted = await trustHook();
    if (!trusted.ok) return trusted;
    await stateSpawnDegrades(sessionGate, trusted.value.foreign);
    return { ok: true, value: trusted.value.hash };
  }

  /** The hooks Codex lists for the session's working directory. */
  async function listHooks(): Promise<Result<JsonObject>> {
    const listed = await ask('hooks/list', { cwds: [request.cwd] }, CODEX_HANDSHAKE_DEADLINE_MS);
    if (!listed.ok) {
      return notActive(`Codex could not list its hooks (${listed.refusal.reason}: ${listed.refusal.detail})`);
    }
    return listed;
  }

  /** Periscope's hook trusted over the wire, as Codex's own interface trusts one. */
  async function trustHook(): Promise<Result<{ hash: string; foreign: readonly string[] }>> {
    const first = await listHooks();
    if (!first.ok) return first;
    const reading = readHookListing(first.value, hookLines);
    if (reading.ours === null) {
      return notActive(
        `${reading.problem ?? "periscope's hook is not listed"}; restarting the host rewrites it`,
      );
    }
    const foreign = reading.foreign.map(
      (hook) => `${hook.eventName} from ${hook.sourcePath} (${hook.source})`,
    );
    const ours = reading.ours;
    if (!ours.enabled) {
      return notActive(
        `periscope's hook at ${hookLines.hooksPath} is disabled in the home's hooks.state; remove that entry`,
      );
    }
    if (ours.trustStatus === 'trusted') return { ok: true, value: { hash: ours.currentHash, foreign } };
    const written = await serializeHookTrust(() =>
      ask('config/batchWrite', hookTrustWrite(ours), CODEX_HANDSHAKE_DEADLINE_MS),
    );
    if (!written.ok) {
      return notActive(
        `Codex refused to record periscope's hook as trusted (${written.refusal.reason}: ${written.refusal.detail})`,
      );
    }
    // The user config reloads after the write; the listing follows it.
    let after: Result<void> = notActive("periscope's hook did not become trusted");
    for (let attempt = 0; attempt < HOOK_TRUST_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((settle) => setTimeout(settle, HOOK_TRUST_RETRY_MS));
      after = await hookAt(ours.currentHash);
      if (after.ok) return { ok: true, value: { hash: ours.currentHash, foreign } };
    }
    return after.ok
      ? notActive("periscope's hook did not become trusted")
      : { ok: false, refusal: after.refusal };
  }

  /** Periscope's hook listed trusted, enabled and with `hash`; why not, otherwise. */
  async function hookAt(hash: string): Promise<Result<void>> {
    const listed = await listHooks();
    if (!listed.ok) return listed;
    const reading = readHookListing(listed.value, hookLines);
    if (reading.ours === null) return notActive(reading.problem ?? "periscope's hook is not listed");
    if (reading.ours.currentHash !== hash) {
      return notActive(`periscope's hook at ${hookLines.hooksPath} changed after it was trusted`);
    }
    if (reading.ours.trustStatus !== 'trusted' || !reading.ours.enabled) {
      return notActive(
        `periscope's hook at ${hookLines.hooksPath} is ${reading.ours.trustStatus}` +
          `${reading.ours.enabled ? '' : ' and disabled'}, not trusted and enabled`,
      );
    }
    return { ok: true, value: undefined };
  }

  /** The degrades this session carries from its open: named in its tier, each raised once. */
  async function stateSpawnDegrades(
    sessionGate: CodexSessionGate,
    foreign: readonly string[],
  ): Promise<void> {
    const found: SpawnDegrade[] = foreign.map((hook) => ({
      name: 'gate-hook-foreign',
      detail: `a hook periscope did not install will run in this session: ${hook}`,
    }));
    const read = await ask(
      'config/read',
      { includeLayers: true, cwd: request.cwd },
      CODEX_HANDSHAKE_DEADLINE_MS,
    );
    if (read.ok) {
      const layers = Array.isArray(read.value['layers']) ? (read.value['layers'] as unknown[]) : [];
      for (const layer of layers) {
        const fields = typeof layer === 'object' && layer !== null ? (layer as JsonObject) : {};
        const named = fields['name'];
        const name = typeof named === 'object' && named !== null && !Array.isArray(named) ? named : {};
        if (name['type'] === 'project' && fields['disabledReason'] === undefined) {
          const folder =
            typeof name['dotCodexFolder'] === 'string' ? name['dotCodexFolder'] : 'a project layer';
          found.push({
            name: 'gate-project-config-active',
            detail: `the workspace's own Codex configuration is in force for this session: ${folder}`,
          });
        }
      }
    } else {
      degrade(`${read.refusal.reason}: config/read: ${read.refusal.detail}`);
    }
    const sandbox = CODEX_MODE_MAP[mode].sandbox;
    if (sandbox === 'danger-full-access') {
      found.push({
        name: 'gate-sandbox-absent',
        detail: `the session's mode runs Codex with sandbox ${sandbox}`,
      });
    } else if (process.platform === 'win32') {
      const readiness = await ask('windowsSandbox/readiness', null, CODEX_HANDSHAKE_DEADLINE_MS);
      const status =
        readiness.ok && typeof readiness.value['status'] === 'string' ? readiness.value['status'] : null;
      if (status !== 'ready') {
        const stated = status ?? `unread (${readiness.ok ? 'no status' : readiness.refusal.detail})`;
        found.push({
          name: 'gate-sandbox-absent',
          detail: `Codex's Windows sandbox is ${stated}, so nothing at the operating system bounds its tools under ${sandbox}`,
        });
      }
    }
    sessionGate.stateSpawnDegrades(found);
  }

  async function readCatalog(): Promise<void> {
    let cursor: string | null = null;
    for (let page = 0; page < MODEL_LIST_PAGES; page += 1) {
      const listed = await ask('model/list', cursor === null ? {} : { cursor }, CODEX_HANDSHAKE_DEADLINE_MS);
      if (!listed.ok) {
        degrade(`${listed.refusal.reason}: ${listed.refusal.detail}`);
        return;
      }
      const catalog = parsed(ModelListResponse, listed.value);
      if (catalog === null) return;
      for (const entry of catalog.data) {
        const known = parsed(CodexModel, entry);
        if (known !== null) {
          efforts.set(
            known.id,
            (known.supportedReasoningEfforts ?? []).map((one) => one.reasoningEffort),
          );
          if ((entry as { isDefault?: unknown }).isDefault === true) catalogDefault = known.id;
        }
      }
      cursor = catalog.nextCursor ?? null;
      if (cursor === null) return;
    }
  }

  /** Start the next held prompt, when no turn is running or starting. */
  function next(): void {
    if (!opened || closed || turn !== null || starting || thread === null) return;
    const text = held.shift();
    if (text === undefined) return;
    starting = true;
    const sent: JsonObject = {
      threadId: thread,
      input: [{ type: 'text', text, text_elements: [] }],
      ...(pending.model === null ? {} : { model: pending.model }),
      ...(pending.effort === null ? {} : { effort: pending.effort }),
      ...(pending.mode === null
        ? {}
        : {
            approvalPolicy: CODEX_MODE_MAP[pending.mode].approvalPolicy,
            sandboxPolicy: codexSandboxPolicy(pending.mode, writeRoots),
            approvalsReviewer: CODEX_APPROVALS_REVIEWER,
          }),
    };
    const applied = { ...pending };
    pending.model = null;
    pending.mode = null;
    pending.effort = null;
    void ask('turn/start', sent, CODEX_TURN_DEADLINE_MS).then((answered) => {
      starting = false;
      if (!answered.ok) {
        degrade(`${answered.refusal.reason}: ${answered.refusal.detail}`);
        next();
        return;
      }
      if (applied.model !== null) model = applied.model;
      if (applied.effort !== null) effort = applied.effort;
      if (applied.mode !== null && CODEX_MODE_MAP[applied.mode].sandbox === 'danger-full-access') {
        unsandboxedMoves += 1;
        gate?.raise(
          'gate-sandbox-absent',
          `the session's mode moved to one that runs Codex with sandbox ${CODEX_MODE_MAP[applied.mode].sandbox}`,
          `mode-${unsandboxedMoves}`,
        );
      }
      const started = parsed(TurnStartResponse, answered.value);
      const id = started?.turn.id ?? null;
      if (id !== null && !settled.has(id)) turn = id;
      output.push({ kind: 'answer', method: 'turn/start', params: sent, result: answered.value });
      if (interruptWhenStarted) {
        interruptWhenStarted = false;
        void interruptTurn();
      }
      if (turn === null) next();
    });
  }

  async function interruptTurn(): Promise<void> {
    if (thread === null || turn === null) return;
    const asked = await ask('turn/interrupt', { threadId: thread, turnId: turn }, CODEX_TURN_DEADLINE_MS);
    if (!asked.ok) degrade(`${asked.refusal.reason}: ${asked.refusal.detail}`);
  }

  async function shutDown(): Promise<void> {
    closed = true;
    budget?.finish();
    gate?.close();
    held.length = 0;
    if (turn !== null) await interruptTurn();
    await peer?.close();
    output.end();
  }

  /** The efforts the current or pending model lists, or null when the catalog does not name it. */
  function effortsNow(): readonly string[] | null {
    const current = pending.model ?? model;
    return current === null ? null : (efforts.get(current) ?? null);
  }

  if (peer !== null) {
    void open().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  }

  async function* messages(): AsyncGenerator<CodexMessage, void> {
    for await (const message of output) yield message;
    if (failure !== null) throw failure;
  }

  return {
    messages: messages(),
    prompt(text: string): boolean {
      if (closed || peer === null || held.length >= MAX_PENDING_PROMPTS) return false;
      if (text.length > CODEX_MAX_INPUT_CHARS) {
        // Codex refuses a longer input outright; said here by name rather than sent to fail there, and
        // answered as not taken, so the caller does not count a turn that will never run.
        degrade(
          `a prompt of ${text.length} characters is past the ${CODEX_MAX_INPUT_CHARS} Codex takes, and was not sent`,
        );
        return false;
      }
      held.push(text);
      next();
      return true;
    },
    async interrupt(): Promise<void> {
      if (closed) return;
      if (starting && turn === null) {
        interruptWhenStarted = true;
        return;
      }
      await interruptTurn();
    },
    setModel(selected: string | null): Promise<void> {
      if (!closed) pending.model = selected ?? model;
      return Promise.resolve();
    },
    setPermissionMode(requested: string): Promise<void> {
      if (!isCodexPermissionMode(requested)) {
        return Promise.reject(
          new Error(`Codex takes ${CODEX_PERMISSION_MODES.join(', ')}, not ${requested}`),
        );
      }
      if (!closed) pending.mode = requested;
      return Promise.resolve();
    },
    setThinking(thinking: ThinkingConfig): Promise<void> {
      if (closed) return Promise.resolve();
      if (thinking.type === 'disabled') {
        const listed = effortsNow();
        if (listed === null || !listed.includes('none')) {
          return Promise.reject(
            new Error(
              `thinking off is effort none, which ${pending.model ?? model ?? 'this model'} does not list`,
            ),
          );
        }
        effortBeforeThinkingOff = pending.effort ?? effort;
        pending.effort = 'none';
        return Promise.resolve();
      }
      if (effortBeforeThinkingOff !== null) {
        pending.effort = effortBeforeThinkingOff;
        effortBeforeThinkingOff = null;
      }
      return Promise.resolve();
    },
    setEffort(level: string): Promise<void> {
      const listed = effortsNow();
      if (listed !== null && !listed.includes(level)) {
        return Promise.reject(
          new Error(
            `effort ${level} is not one ${pending.model ?? model ?? 'this model'} lists: ${listed.join(', ')}`,
          ),
        );
      }
      if (!closed) pending.effort = level;
      return Promise.resolve();
    },
    pluginsApplied(): Promise<boolean | null> {
      return plugins;
    },
    openStep(): string | null {
      return budget?.describe() ?? null;
    },
    close(): void {
      if (closed) return;
      void shutDown();
    },
  };
}

/** The instructions a request names, in Codex's two lanes: the base replaced, or an append. */
function instructions(prompt: AgentProcessRequest['systemPrompt']): JsonObject {
  if (prompt === null) return {};
  if (typeof prompt === 'string') return { baseInstructions: prompt };
  if (isRuntimeDefaultPrompt(prompt))
    return prompt.append === undefined ? {} : { developerInstructions: prompt.append };
  return {};
}
