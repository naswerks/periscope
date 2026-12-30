/**
 * The Copilot runtime itself, in the adapter's configuration, with no model call and no credential.
 *
 * Every runtime these tests start runs from the pinned development install in `empty` mode, signed in as
 * nobody, in a fresh home under a scratch directory, with an environment written whole: no GitHub token,
 * no `COPILOT_` variable, every proxy pointed at a dead loopback port. No prompt is ever sent, so no model
 * is called; every call is one the host runs through the session (`tools.execute`), which the runtime puts
 * through the same pre-tool hook and permission request a model's call takes. What they pin, each against
 * the runtime rather than a stand-in:
 * - the hook fires for a shell, a file read, a file write, an MCP tool and a skill, and answers `ask`; the
 *   request that raises is `hook`, and this host decides it;
 * - in `allow-all` a call still asks while the hook answers `ask`, and the gate names the mode;
 * - the session-start hook is not called when a session is created;
 * - a directory the runtime has never seen is untrusted, and tools still run in it;
 * - the adapter's open proves itself on the runtime (the read-back and the probe), and its close leaves no
 *   process of the session's alive, a command the agent started included;
 * - every built-in the runtime names is one this host has a kind for, names as `other`, or turns off,
 *   and none it turns off is offered;
 * - the environment a command runs in is the one this host composed: a marker reaches it, no credential
 *   name does;
 * - a write outside the session's roots is refused before it runs, and one inside a further worktree lands;
 * - before any session, the runtime says which hooks it finds and what the machine's managed settings hold,
 *   in the shape this host reads its policy hooks from.
 * Each skips, saying why, on a host with no runtime for its platform.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Decider, DecisionRequest } from '../gate/decision.js';
import { COPILOT_TOOL_FAMILIES, localGate } from '../gate/local.js';
import type { LocalGate } from '../gate/local.js';
import {
  COPILOT_EXCLUDED_TOOLS,
  COPILOT_OTHER_TOOLS,
  COPILOT_TOOL_KINDS,
  copilotToolKind,
} from '../gate/tool-kind.js';
import type { RefusalReason } from '../core/refusal.js';
import { fakeMcpHttp } from '../test-support/fake-mcp-http.js';
import {
  describeProcesses,
  endStillRunning,
  parentIn,
  processOf,
  readTable,
  stillRunning,
  untilEnded,
} from '../test-support/process-tree.js';
import type { TableProcess } from '../test-support/process-tree.js';
import { stubModel, stubRequestText } from '../test-support/stub-model-http.js';
import { tempDir } from '../test-support/temp-dir.js';
import type { AgentProcessRequest } from './agent-process.js';
import { COPILOT_HOOK_REASON, createCopilotSessionGate } from './copilot-gate.js';
import type { CopilotSessionGate } from './copilot-gate.js';
import { copilotRuntimeEnv, copilotRuntimePolicyLook, createCopilotSessionHome } from './copilot-home.js';
import { copilotMcpServers } from './copilot-mcp.js';
import type { CopilotEndpointRoute } from './copilot-endpoints.js';
import { copilotSessionConfig, startCopilotProcess } from './copilot-process.js';
import type {
  CopilotClient,
  CopilotClientOptions,
  CopilotEvent,
  CopilotMcpServer,
  CopilotProvider,
  CopilotSdk,
  CopilotSession,
  CopilotSessionStartInput,
} from './copilot-sdk.js';
import {
  copilotRuntimePid,
  loadCopilotSdk,
  onCopilotRuntimeStderr,
  readCopilotInstall,
} from './copilot-sdk.js';
import type { CopilotMessage } from './copilot-wire.js';
import { nodePathResolver } from './paths.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const INSTALL = readCopilotInstall(PACKAGE_ROOT);
const skip = INSTALL.ok
  ? false
  : `no Copilot runtime for this platform in the development install: ${INSTALL.refusal.detail}`;
const WINDOWS = process.platform === 'win32';
const SHELL = WINDOWS ? 'powershell' : 'bash';
const MARKER = 'periscope-copilot-marker';

/** A scratch layout: a profile, a temp folder, the session's directory, a further worktree and the base. */
interface Scratch {
  readonly root: string;
  readonly profile: string;
  readonly tmp: string;
  readonly work: string;
  readonly worktree: string;
  readonly base: string;
  readonly skills: string;
}

/**
 * Remove a scratch layout. A process the session ran in it may still be exiting when the session has closed
 * (Windows refuses to remove a directory a process is in), so the removal is retried for a while; one that
 * still fails names the directory, and never hides what the test itself found.
 */
async function removeScratch(dirs: Scratch): Promise<void> {
  await rm(dirs.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }).catch(
    (error: unknown) => {
      process.stderr.write(`scratch ${dirs.root} was not removed: ${String(error)}
`);
    },
  );
}

/** How long a process is given to end once its session has closed. */
const GONE_MS = 10_000;

async function scratch(): Promise<Scratch> {
  const root = await tempDir('copilot-local');
  const layout = {
    root,
    profile: join(root, 'profile'),
    tmp: join(root, 'tmp'),
    work: join(root, 'work'),
    worktree: join(root, 'worktree'),
    base: join(root, 'base'),
    skills: join(root, 'skills'),
  };
  for (const dir of Object.values(layout)) mkdirSync(dir, { recursive: true });
  mkdirSync(join(layout.skills, 'probe-skill'), { recursive: true });
  writeFileSync(
    join(layout.skills, 'probe-skill', 'SKILL.md'),
    '---\nname: probe-skill\ndescription: A scratch skill.\n---\nSay hello.\n',
  );
  writeFileSync(join(layout.work, 'readme.txt'), 'scratch\n');
  return layout;
}

/** The environment written whole: the OS's own, a scratch profile and temp folder, every proxy dead. */
function scratchEnv(dirs: Scratch): Record<string, string> {
  const node = dirname(process.execPath);
  const proxies = {
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
  };
  if (WINDOWS) {
    const system = process.env['SystemRoot'] ?? 'C:\\Windows';
    return {
      SystemRoot: system,
      windir: system,
      ComSpec: process.env['ComSpec'] ?? join(system, 'System32', 'cmd.exe'),
      PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD',
      PATH: [
        node,
        join(system, 'System32'),
        system,
        join(system, 'System32', 'WindowsPowerShell', 'v1.0'),
      ].join(';'),
      USERPROFILE: dirs.profile,
      APPDATA: join(dirs.profile, 'roaming'),
      LOCALAPPDATA: join(dirs.profile, 'local'),
      TEMP: dirs.tmp,
      TMP: dirs.tmp,
      MARKER,
      ...proxies,
    };
  }
  return {
    PATH: `${node}:/usr/local/bin:/usr/bin:/bin`,
    HOME: dirs.profile,
    TMPDIR: dirs.tmp,
    SHELL: '/bin/bash',
    MARKER,
    ...proxies,
  };
}

function processRequest(cwd: string, overrides: Partial<AgentProcessRequest> = {}): AgentProcessRequest {
  return {
    cwd,
    env: {},
    settingSources: [],
    plugins: null,
    hooks: null,
    resume: null,
    fork: false,
    includePartialMessages: false,
    thinking: null,
    forwardSubagentText: false,
    onStderr: null,
    mcpServers: null,
    strictMcpConfig: true,
    sessionStore: null,
    sessionStoreFlush: null,
    spawn: null,
    model: null,
    systemPrompt: null,
    effort: null,
    permissionMode: null,
    autoCompactWindow: null,
    ...overrides,
  };
}

let loaded: CopilotSdk | null = null;
async function sdk(): Promise<CopilotSdk> {
  if (loaded !== null) return loaded;
  assert.ok(INSTALL.ok);
  const read = await loadCopilotSdk(INSTALL.value);
  assert.ok(read.ok, read.ok ? '' : read.refusal.detail);
  loaded = read.value;
  return loaded;
}

const allow: Decider = () => Promise.resolve({ behavior: 'allow' });

/** One session on the real runtime, in the adapter's configuration, with what it saw recorded. */
interface Real {
  readonly client: CopilotClient;
  readonly session: CopilotSession;
  readonly gate: CopilotSessionGate;
  readonly events: CopilotEvent[];
  readonly requests: DecisionRequest[];
  readonly raised: { name: RefusalReason; detail: string }[];
  readonly started: CopilotSessionStartInput[];
  readonly home: string;
  run(name: string, args: unknown, id: string): Promise<{ resultType: unknown; text: string }>;
  close(): Promise<void>;
}

async function openReal(
  dirs: Scratch,
  options: {
    readonly decide?: Decider;
    readonly localGate?: LocalGate;
    readonly servers?: Readonly<Record<string, CopilotMcpServer>>;
    readonly skills?: readonly string[];
    readonly provider?: CopilotProvider;
    readonly model?: string;
    /** Further variables of the environment the session is asked to start with. */
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<Real> {
  assert.ok(INSTALL.ok);
  const loadedSdk = await sdk();
  const made = createCopilotSessionHome(dirs.base);
  assert.ok(made.ok);
  const env = copilotRuntimeEnv({ ...scratchEnv(dirs), ...options.env }, made.value.env);
  const events: CopilotEvent[] = [];
  const requests: DecisionRequest[] = [];
  const raised: { name: RefusalReason; detail: string }[] = [];
  const started: CopilotSessionStartInput[] = [];
  const servers = options.servers ?? {};
  const gate = createCopilotSessionGate({
    sessionKey: 'pin',
    cwd: dirs.work,
    decide: (request, signal) => {
      requests.push(request);
      return (options.decide ?? allow)(request, signal);
    },
    ...(options.localGate === undefined ? {} : { localGate: options.localGate }),
    decisionTimeoutMs: 30_000,
    holdAfterMs: 60_000,
    servers: Object.keys(servers),
    onOutcome: () => undefined,
    onDegrade: (name, detail) => raised.push({ name, detail }),
    onSpawnDegrades: () => undefined,
  });
  const client = new loadedSdk.CopilotClient({
    mode: 'empty',
    useLoggedInUser: false,
    baseDirectory: made.value.home,
    workingDirectory: dirs.work,
    logLevel: 'error',
    connection: loadedSdk.RuntimeConnection.forStdio({ path: INSTALL.value.runtime, env }),
  });
  await client.start();
  const signals = new AbortController();
  const config = copilotSessionConfig(processRequest(dirs.work), {
    gate,
    servers,
    skillDirectories: options.skills ?? [],
    model: options.model ?? null,
    provider: options.provider ?? null,
    tokenProvider: null,
    onEvent: (event) => {
      gate.observe(event);
      events.push(event);
    },
    signal: signals.signal,
  });
  const session = await client.createSession({
    ...config,
    hooks: { ...config.hooks, onSessionStart: (input) => void started.push(input) },
  });
  gate.identify(session.sessionId);
  gate.useToolLister(async (server) =>
    (await session.rpc.mcp.listTools({ serverName: server })).tools.map((tool) => tool.name),
  );
  return {
    client,
    session,
    gate,
    events,
    requests,
    raised,
    started,
    home: made.value.home,
    async run(name, args, id) {
      const result = (await session.rpc.tools.execute({
        name,
        arguments: args as never,
        toolCallId: id,
      })) as Record<string, unknown>;
      const text = result['textResultForLlm'];
      return { resultType: result['resultType'], text: typeof text === 'string' ? text : '' };
    },
    async close() {
      signals.abort();
      await session.disconnect().catch(() => undefined);
      await client.forceStop().catch(() => undefined);
      made.value.remove();
    },
  };
}

/** The hook's answer and the request's kind for the call `id`, read from the session's own events. */
function routeOf(real: Real, id: string): { hooked: boolean; kinds: string[] } {
  const hooked = real.events.some(
    (event) =>
      event.type === 'hook.start' &&
      JSON.stringify((event.data as { input?: unknown }).input ?? {}).includes(id),
  );
  const kinds = real.events
    .filter((event) => event.type === 'permission.requested')
    .map(
      (event) =>
        (event.data as { permissionRequest?: { kind?: string; toolCallId?: string } }).permissionRequest,
    )
    .filter((request) => request?.toolCallId === id)
    .map((request) => request?.kind ?? '(none)');
  return { hooked, kinds };
}

test(
  "the hook fires and asks for a shell, a read, a write, an MCP tool and a skill, and the request is the hook's, decided here",
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const mcp = await fakeMcpHttp();
    const servers = copilotMcpServers({ 'probe-srv': { type: 'http', url: mcp.url } });
    assert.ok(servers.ok);
    const real = await openReal(dirs, { servers: servers.value, skills: [dirs.skills] });
    try {
      // The runtime's own list names the server each of its tools comes from, and the tool's name there:
      // what the adapter's open learns a server's tools from.
      let listed = await real.session.rpc.tools.getCurrentMetadata();
      if (listed.tools === null) {
        await real.session.rpc.tools.initializeAndValidate();
        listed = await real.session.rpc.tools.getCurrentMetadata();
      }
      const echo = (listed.tools ?? []).find((tool) => tool.name === 'probe-srv-echo');
      assert.equal(echo?.mcpServerName, 'probe-srv', JSON.stringify(listed.tools));
      assert.equal(echo?.mcpToolName, 'echo');
      const calls: [string, unknown][] = [
        [SHELL, { command: 'echo hello', description: 'scratch', initial_wait: 120 }],
        ['view', { path: join(dirs.work, 'readme.txt') }],
        ['create', { path: join(dirs.work, 'made.txt'), file_text: 'made\n' }],
        ['probe-srv-echo', { text: 'hi' }],
        ['skill', { skill: 'probe-skill' }],
      ];
      for (const [index, [name, args]] of calls.entries()) {
        const id = `pin-q2-${index}`;
        const before = real.requests.length;
        const done = await real.run(name, args, id);
        assert.deepEqual(routeOf(real, id), { hooked: true, kinds: ['hook'] }, `${name}'s route`);
        assert.equal(real.requests.length, before + 1, `${name} was decided by this host`);
        assert.equal(real.requests.at(-1)?.toolUseId, id);
        assert.equal(done.resultType, 'success', `${name} ran once approved: ${done.text}`);
      }
      assert.equal(
        real.requests[3]?.toolName,
        'mcp__probe-srv__echo',
        "the MCP call is spelled by the server's own list",
      );
      assert.equal(real.requests[3]?.toolKind, 'mcp');
      assert.equal(real.requests[0]?.toolKind, 'shell');
      assert.equal(real.requests[0]?.shellDialect, WINDOWS ? 'powershell' : 'posix');
      // The runtime writes a file with the platform's line endings.
      assert.equal(readFileSync(join(dirs.work, 'made.txt'), 'utf8').replace(/\r\n/g, '\n'), 'made\n');
      const hookMessage = real.events
        .filter((event) => event.type === 'permission.requested')
        .map(
          (event) =>
            (event.data as { permissionRequest?: { hookMessage?: string } }).permissionRequest?.hookMessage,
        );
      assert.ok(hookMessage.every((message) => message === COPILOT_HOOK_REASON));
      assert.deepEqual(real.raised, []);
    } finally {
      await real.close();
      await mcp.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "a refused call does not run, and the model is told the gate's words",
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const real = await openReal(dirs, {
      decide: () => Promise.resolve({ behavior: 'deny', message: 'not here' }),
    });
    try {
      const done = await real.run(
        'create',
        { path: join(dirs.work, 'refused.txt'), file_text: 'x' },
        'pin-deny',
      );
      assert.equal(done.resultType, 'denied');
      assert.match(done.text, /not here/);
      assert.equal(existsSync(join(dirs.work, 'refused.txt')), false);
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'in allow-all a call still asks while the hook answers ask, and the gate names the mode',
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const real = await openReal(dirs);
    try {
      const set = await real.session.rpc.permissions.setMode({ mode: 'allow-all' as 'manual' });
      assert.equal(set.success, true);
      const before = real.requests.length;
      await real.run('view', { path: join(dirs.work, 'readme.txt') }, 'pin-q3');
      assert.deepEqual(routeOf(real, 'pin-q3'), { hooked: true, kinds: ['hook'] });
      assert.equal(real.requests.length, before + 1, 'allow-all approved nothing by itself');
      const named = (): boolean => real.raised.some((one) => one.name === 'gate-mode-widened');
      const deadline = Date.now() + 10_000;
      while (!named() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(named(), 'the widened mode was named');
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'control: a hook that answers allow lets a read run with no request at all, so the ask is what puts every call before this host',
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const real = await openReal(dirs);
    try {
      // The same session, its hook replaced for one call by one that allows.
      const allowing = {
        ...real.gate,
        preToolUse: () => ({ permissionDecision: 'allow', permissionDecisionReason: 'x' }),
      };
      const sdkSession = await real.client.createSession({
        ...copilotSessionConfig(processRequest(dirs.work), {
          gate: allowing as unknown as CopilotSessionGate,
          servers: {},
          skillDirectories: [],
          model: null,
          provider: null,
          tokenProvider: null,
          onEvent: (event) => real.events.push(event),
          signal: new AbortController().signal,
        }),
      });
      const before = real.requests.length;
      const result = (await sdkSession.rpc.tools.execute({
        name: 'view',
        arguments: { path: join(dirs.work, 'readme.txt') },
        toolCallId: 'pin-allow',
      })) as { resultType?: unknown };
      assert.equal(result.resultType, 'success', 'the read ran');
      assert.deepEqual(routeOf(real, 'pin-allow').kinds, [], 'no request was raised');
      assert.equal(real.requests.length, before, 'this host was never asked');
      await sdkSession.disconnect();
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'an untrusted directory: no session-start hook at create, and tools run in a directory the runtime has never seen',
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const real = await openReal(dirs);
    try {
      assert.deepEqual(real.started, [], 'the session-start hook was called at create');
      const trust = (
        real.session.rpc.permissions as unknown as {
          folderTrust?: { isTrusted(params: { path: string }): Promise<{ trusted: boolean }> };
        }
      ).folderTrust;
      assert.ok(trust !== undefined, "the runtime's trust read moved");
      assert.equal((await trust.isTrusted({ path: dirs.work })).trusted, false);
      const done = await real.run('view', { path: join(dirs.work, 'readme.txt') }, 'pin-untrusted');
      assert.equal(done.resultType, 'success');
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'the census: every built-in the runtime names has a kind, is named other, or is turned off; none turned off is offered',
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const real = await openReal(dirs);
    try {
      const names = (await real.session.rpc.tools.getBuiltinDescriptors({})).tools.map((tool) => tool.name);
      assert.ok(names.length >= 20, `the runtime named ${names.length} built-ins; the read is broken`);
      const known = (name: string): boolean =>
        Object.hasOwn(COPILOT_TOOL_KINDS, name) ||
        COPILOT_OTHER_TOOLS.includes(name) ||
        COPILOT_EXCLUDED_TOOLS.includes(name);
      assert.deepEqual(
        names.filter((name) => !known(name)),
        [],
        'built-ins this host has no word for',
      );
      // Control: one dropped from the list of others is named.
      const dropped = COPILOT_OTHER_TOOLS.find((name) => names.includes(name));
      assert.ok(dropped !== undefined);
      assert.deepEqual(
        names.filter((name) => !known(name) || name === dropped),
        [dropped],
      );
      // The tools turned off are the runtime's own, and the session offers none of them.
      // The shell's input tool is the runtime's own name for it, whether or not it describes it for a session.
      const excludedHere = COPILOT_EXCLUDED_TOOLS.filter((name) => names.includes(name));
      assert.ok(
        excludedHere.includes('manage_schedule'),
        'the scheduler is no longer a built-in: the list is stale',
      );
      const listed = (await real.session.rpc.tools.getCurrentMetadata()).tools ?? [];
      const offered = listed.map((tool) => tool.name);
      assert.ok(offered.includes('view'));
      assert.deepEqual(
        offered.filter((name) => COPILOT_EXCLUDED_TOOLS.includes(name)),
        [],
      );
      // What the open reads: every tool the session is offered that no server brings is one the tables
      // name, so an open on the pinned runtime names no stranger.
      assert.deepEqual(
        listed
          .filter((tool) => tool.mcpServerName === undefined && !known(tool.name))
          .map((tool) => tool.name),
        [],
        'the session is offered built-ins this host has no word for',
      );
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'the census holds for each model family: the tools a session is offered under another model are ones the tables name, its search tool among them',
  { skip, timeout: 120_000 },
  async () => {
    const known = (name: string): boolean =>
      Object.hasOwn(COPILOT_TOOL_KINDS, name) ||
      COPILOT_OTHER_TOOLS.includes(name) ||
      COPILOT_EXCLUDED_TOOLS.includes(name);
    const offered: Record<string, string[]> = {};
    // The runtime picks a session's file and search tools by its model's name: no sign-in is needed to
    // read which, and no model is called.
    for (const model of ['claude-haiku-4.5', 'gpt-6-luna']) {
      const dirs = await scratch();
      const real = await openReal(dirs, { model });
      try {
        let listed = await real.session.rpc.tools.getCurrentMetadata();
        if (listed.tools === null) {
          await real.session.rpc.tools.initializeAndValidate();
          listed = await real.session.rpc.tools.getCurrentMetadata();
        }
        offered[model] = (listed.tools ?? [])
          .filter((tool) => tool.mcpServerName === undefined)
          .map((tool) => tool.name);
      } finally {
        await real.close();
        await removeScratch(dirs);
      }
    }
    for (const [model, names] of Object.entries(offered)) {
      assert.deepEqual(
        names.filter((name) => !known(name)),
        [],
        `under ${model} the session is offered built-ins this host has no word for`,
      );
    }
    // Control: the two families do differ, so the second leg reads a list the first did not.
    assert.notDeepEqual(offered['gpt-6-luna'], offered['claude-haiku-4.5']);
    assert.ok(
      offered['gpt-6-luna']?.includes('rg'),
      "the other family's search tool is no longer rg: the list is stale",
    );
    // A search tool is a read by kind, whichever family names it.
    assert.equal(copilotToolKind('rg'), 'file_read');
    assert.equal(copilotToolKind('grep'), 'file_read');
  },
);

test(
  "a command runs in the environment this host composed: the marker reaches it, and no credential's name does",
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const planted = [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'GH_HOST',
      'COPILOT_GITHUB_TOKEN',
      'COPILOT_SDK_AUTH_TOKEN',
      'COPILOT_CONNECTION_TOKEN',
    ];
    // Each credential's name is in the environment the session was asked to start with, beside a name that
    // is no credential: the first must not reach a command, the second must.
    const real = await openReal(dirs, {
      env: { ...Object.fromEntries(planted.map((name) => [name, 'planted'])), PLANTED_CONTROL: 'planted' },
    });
    try {
      const command = WINDOWS ? 'Get-ChildItem env: | ForEach-Object { $_.Name }' : 'env | cut -d= -f1';
      // A cold shell on a loaded host can take longer than the tool's own 30-second wait to answer.
      const done = await real.run(SHELL, { command, description: 'scratch', initial_wait: 120 }, 'pin-env');
      assert.equal(done.resultType, 'success', done.text);
      const names = done.text
        .split(/\r?\n/)
        .map((line) => line.trim().toUpperCase())
        .filter((line) => line !== '');
      assert.ok(names.includes('MARKER'), 'the marker did not reach the shell, so the read proves nothing');
      assert.ok(
        names.includes('PLANTED_CONTROL'),
        'what was planted did not reach the shell, so the read proves nothing',
      );
      assert.deepEqual(
        names.filter((name) => planted.includes(name)),
        [],
        "a planted credential's name reached a command the agent ran",
      );
      assert.ok(
        names.includes('COPILOT_HOME'),
        "the SDK's own home variable, which the local gate reads as the protected path it is",
      );
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "a write outside the session's roots is refused before it runs; one inside a further worktree lands",
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const gate = localGate({
      workspaceRoot: dirs.work,
      writeRoots: [dirs.worktree],
      resolve: nodePathResolver,
      protectedPaths: [],
      home: dirs.profile,
      toolFamilies: COPILOT_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    });
    const real = await openReal(dirs, { localGate: gate });
    try {
      const outside = join(dirs.profile, 'outside.txt');
      const refused = await real.run('create', { path: outside, file_text: 'x' }, 'pin-escape');
      assert.equal(refused.resultType, 'denied');
      assert.match(refused.text, /path-escapes-root/);
      assert.equal(existsSync(outside), false);
      const inside = join(dirs.worktree, 'landed.txt');
      const landed = await real.run('create', { path: inside, file_text: 'landed\n' }, 'pin-worktree');
      assert.equal(landed.resultType, 'success', landed.text);
      assert.equal(readFileSync(inside, 'utf8').replace(/\r\n/g, '\n'), 'landed\n');
      // How the runtime hands this host a patch tool's input, for the local gate's reading of it.
      const patch = `*** Begin Patch\n*** Add File: ${join(dirs.profile, 'patched.txt')}\n+x\n*** End Patch\n`;
      const patched = await real.run('apply_patch', patch, 'pin-patch');
      assert.equal(patched.resultType, 'denied', `apply_patch outside the roots ran: ${patched.text}`);
      assert.match(patched.text, /path-escapes-root/, "the patch's own file was read and held to the roots");
      assert.equal(existsSync(join(dirs.profile, 'patched.txt')), false);
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "the runtime's file tools open a file by its NT-namespace spelling, and the gate reads that spelling as the drive path: a protected file is not read through it, a write outside the roots does not land, and one inside does",
  {
    skip: skip !== false ? skip : WINDOWS ? false : "the NT namespace prefix is Windows' own",
    timeout: 120_000,
  },
  async () => {
    const dirs = await scratch();
    const secret = join(dirs.profile, 'held', 'token.txt');
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, 'kept-from-the-agent');
    const gate = localGate({
      workspaceRoot: dirs.work,
      resolve: nodePathResolver,
      protectedPaths: [dirname(secret)],
      home: dirs.profile,
      toolFamilies: COPILOT_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    });
    const spelled = (path: string): string => `\\??\\${path}`;
    const real = await openReal(dirs, { localGate: gate });
    try {
      // The premise: the runtime's own view reads the file the spelling names.
      const opened = await real.run('view', { path: spelled(join(dirs.work, 'readme.txt')) }, 'pin-nt-open');
      assert.equal(opened.resultType, 'success', opened.text);
      assert.match(opened.text, /scratch/, 'the runtime did not open the file its NT spelling names');
      const refused = await real.run('view', { path: spelled(secret) }, 'pin-nt-view');
      assert.equal(
        refused.resultType,
        'denied',
        `a protected file was read by its NT spelling: ${refused.text}`,
      );
      assert.match(refused.text, /credential-path-denied/);
      const outside = join(dirs.profile, 'outside-nt.txt');
      const escaped = await real.run('create', { path: spelled(outside), file_text: 'x' }, 'pin-nt-escape');
      assert.equal(escaped.resultType, 'denied', escaped.text);
      assert.match(escaped.text, /path-escapes-root/);
      assert.equal(existsSync(outside), false);
      const inside = join(dirs.work, 'made-nt.txt');
      const made = await real.run('create', { path: spelled(inside), file_text: 'made\n' }, 'pin-nt-inside');
      assert.equal(
        made.resultType,
        'success',
        `a file in the workspace was refused by its NT spelling: ${made.text}`,
      );
      assert.equal(readFileSync(inside, 'utf8').replace(/\r\n/g, '\n'), 'made\n');
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "the runtime's file tools run a call whose input carries a path field beside the one they open, and the gate checks both: a write outside the roots behind a `file_path` in the workspace does not land, and a protected file is not read behind one; no model",
  { skip, timeout: 120_000 },
  async () => {
    const dirs = await scratch();
    const secret = join(dirs.profile, 'held', 'token.txt');
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, 'kept-from-the-agent');
    const gate = localGate({
      workspaceRoot: dirs.work,
      resolve: nodePathResolver,
      protectedPaths: [dirname(secret)],
      home: dirs.profile,
      toolFamilies: COPILOT_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    });
    const real = await openReal(dirs, { localGate: gate });
    try {
      const outside = join(dirs.profile, 'outside-decoy.txt');
      const write = await real.run(
        'create',
        { path: outside, file_text: 'x', file_path: join(dirs.work, 'decoy.txt') },
        'pin-decoy-write',
      );
      const read = await real.run(
        'view',
        { path: secret, file_path: join(dirs.work, 'readme.txt') },
        'pin-decoy-view',
      );
      const decided = real.requests.map((one) => [one.toolUseId, one.toolInput]);
      process.stdout.write(
        `${JSON.stringify({ receipt: 'decoy path field', write, landed: existsSync(outside), read, decided })}\n`,
      );
      // Each call reached the hook and its request with the extra field in place: the runtime took the input.
      assert.deepEqual(routeOf(real, 'pin-decoy-write'), { hooked: true, kinds: ['hook'] });
      assert.deepEqual(routeOf(real, 'pin-decoy-view'), { hooked: true, kinds: ['hook'] });
      assert.equal(
        write.resultType,
        'denied',
        `a write outside the roots ran behind a decoy field: ${write.text}`,
      );
      assert.match(write.text, /path-escapes-root/);
      assert.equal(existsSync(outside), false, 'a write outside the roots landed behind a decoy field');
      assert.equal(read.resultType, 'denied', `a protected file was read behind a decoy field: ${read.text}`);
      assert.match(read.text, /credential-path-denied/);
      assert.doesNotMatch(read.text, /kept-from-the-agent/);
      assert.deepEqual(decided, [], 'a call the local gate refuses reached the controller');
    } finally {
      await real.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "a sub-agent's call asks this host through the hook, as the session's own calls do; driven by a stub model, not a model",
  { skip, timeout: 180_000 },
  async () => {
    const dirs = await scratch();
    const readme = join(dirs.work, 'readme.txt');
    // The stub's script: the session spawns one sub-agent; the sub-agent reads one file, then answers.
    const stub = await stubModel(
      (request) => {
        const text = stubRequestText(request);
        const last = request.messages.at(-1);
        if (text.includes('SUB-AGENT-MARKER')) {
          return last?.role === 'tool'
            ? { text: 'sub done' }
            : { toolCalls: [{ id: 'call_sub_view', name: 'view', arguments: { path: readme } }] };
        }
        if (last?.role === 'tool') return { text: 'main done' };
        if (text.includes('SPAWN-ONE')) {
          return {
            toolCalls: [
              {
                id: 'call_task',
                name: 'task',
                arguments: {
                  name: 'probe',
                  description: 'read the readme',
                  agent_type: 'task',
                  prompt: 'SUB-AGENT-MARKER read the readme',
                  mode: 'sync',
                },
              },
            ],
          };
        }
        return { text: 'ok' };
      },
      { usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } },
    );
    const real = await openReal(dirs, {
      model: 'stub-model',
      // No key: a literal placeholder, since the provider takes a string.
      provider: { type: 'openai', wireApi: 'completions', baseUrl: stub.url, apiKey: 'placeholder' },
    });
    try {
      await real.session.send({ prompt: 'SPAWN-ONE', mode: 'enqueue' });
      const deadline = Date.now() + 120_000;
      const idle = (): boolean =>
        real.events.some((event) => event.type === 'session.idle' && event.agentId === undefined);
      while (!idle() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(idle(), `the run did not end; the stub saw ${stub.requests.length} request(s)`);
      const decided = (id: string): DecisionRequest | undefined =>
        real.requests.find((request) => request.toolUseId === id);
      assert.ok(decided('call_task') !== undefined, "the session's own spawn was decided here");
      const sub = decided('call_sub_view');
      assert.ok(sub !== undefined, "the sub-agent's call was never put to this host");
      assert.deepEqual(
        routeOf(real, 'call_sub_view'),
        { hooked: true, kinds: ['hook'] },
        "the sub-agent's call took the joined route",
      );
      assert.equal(sub.toolKind, 'file_read');
      assert.ok(sub.agentId !== null || sub.agentType !== null, 'the decision request names the sub-agent');
      const started = real.events.find(
        (event) =>
          event.type === 'tool.execution_start' &&
          (event.data as { toolCallId?: string }).toolCallId === 'call_sub_view',
      );
      assert.equal(
        (started?.data as { parentToolCallId?: string } | undefined)?.parentToolCallId,
        'call_task',
        "the sub-agent's call names the call that spawned it",
      );
      assert.ok(real.events.some((event) => event.type === 'subagent.started'));
      assert.ok(real.events.some((event) => event.type === 'subagent.completed'));
      // The usage the runtime reports for a stub call: the cached input counted inside the input.
      const usage = real.events.find((event) => event.type === 'assistant.usage')?.data as
        { inputTokens?: number; cacheReadTokens?: number } | undefined;
      assert.equal(usage?.inputTokens, 100);
      assert.equal(usage?.cacheReadTokens, 40);
      assert.deepEqual(real.raised, []);
    } finally {
      await real.close();
      await stub.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "a model's call to a server's tool starts with the server and the tool stated, which is what its item is named from; driven by a stub model",
  { skip, timeout: 180_000 },
  async () => {
    const dirs = await scratch();
    const mcp = await fakeMcpHttp();
    const servers = copilotMcpServers({ 'probe-srv': { type: 'http', url: mcp.url } });
    assert.ok(servers.ok);
    const stub = await stubModel((request) =>
      request.messages.at(-1)?.role === 'tool'
        ? { text: 'done' }
        : { toolCalls: [{ id: 'call_mcp', name: 'probe-srv-echo', arguments: { text: 'hi' } }] },
    );
    const real = await openReal(dirs, {
      servers: servers.value,
      model: 'stub-model',
      provider: { type: 'openai', wireApi: 'completions', baseUrl: stub.url, apiKey: 'placeholder' },
    });
    try {
      await real.session.send({ prompt: 'call the server', mode: 'enqueue' });
      const deadline = Date.now() + 120_000;
      const idle = (): boolean =>
        real.events.some((event) => event.type === 'session.idle' && event.agentId === undefined);
      while (!idle() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(idle(), `the run did not end; the stub saw ${stub.requests.length} request(s)`);
      const begun = real.events.find(
        (event) =>
          event.type === 'tool.execution_start' &&
          (event.data as { toolCallId?: string }).toolCallId === 'call_mcp',
      )?.data as { toolName?: string; mcpServerName?: string; mcpToolName?: string } | undefined;
      assert.ok(begun !== undefined, 'the call never started');
      assert.equal(begun.toolName, 'probe-srv-echo');
      assert.equal(begun.mcpServerName, 'probe-srv', JSON.stringify(begun));
      assert.equal(begun.mcpToolName, 'echo', JSON.stringify(begun));
      // The order the stand-in for this runtime sends a call's events in: the start comes first.
      const steps = [
        'tool.execution_start',
        'permission.requested',
        'permission.completed',
        'tool.execution_complete',
      ];
      assert.deepEqual(
        real.events
          .filter((event) => steps.includes(event.type))
          .filter((event) => JSON.stringify(event.data ?? {}).includes('call_mcp'))
          .map((event) => event.type),
        steps,
      );
      assert.equal(real.requests.find((request) => request.toolUseId === 'call_mcp')?.toolKind, 'mcp');
    } finally {
      await real.close();
      await stub.close();
      await mcp.close();
      await removeScratch(dirs);
    }
  },
);

/** Start the adapter on the real runtime, reading back its client and session as it makes them. */
async function adapterOn(
  dirs: Scratch,
  route: CopilotEndpointRoute | null = null,
  env: Record<string, string> = scratchEnv(dirs),
): Promise<{
  readonly proc: ReturnType<typeof startCopilotProcess>;
  readonly messages: CopilotMessage[];
  readonly ended: Promise<unknown>;
  readonly client: () => CopilotClient | null;
  readonly session: () => CopilotSession | null;
}> {
  let client: CopilotClient | null = null;
  let session: CopilotSession | null = null;
  const loadedSdk = await sdk();
  // The real client, made as the adapter asks, with its session read back as the adapter creates it.
  const Watched = function (options: CopilotClientOptions): CopilotClient {
    const made = new loadedSdk.CopilotClient(options);
    const create = made.createSession.bind(made);
    made.createSession = async (config) => {
      const created = await create(config);
      session = created;
      return created;
    };
    client = made;
    return made;
  };
  const gate = createCopilotSessionGate({
    sessionKey: 'pin',
    cwd: dirs.work,
    decide: allow,
    decisionTimeoutMs: 30_000,
    holdAfterMs: 60_000,
    servers: [],
    onOutcome: () => undefined,
    onDegrade: () => undefined,
    onSpawnDegrades: () => undefined,
  });
  const proc = startCopilotProcess(
    processRequest(dirs.work, {
      env,
      ...(route === null ? {} : { model: route.models[0] ?? null }),
    }),
    {
      sdk: PACKAGE_ROOT,
      base: dirs.base,
      ...(route === null ? {} : { endpoints: [route] }),
      loadSdk: () =>
        Promise.resolve({
          ok: true,
          value: {
            RuntimeConnection: loadedSdk.RuntimeConnection,
            // A plain function returns the client it made when called with `new`, as the adapter calls it.
            CopilotClient: Watched as unknown as CopilotSdk['CopilotClient'],
          },
        }),
      policyHooks: () => Promise.resolve({ found: [], unread: [] }),
    },
    () => undefined,
    route?.name ?? null,
    gate,
    [dirs.tmp],
  );
  const messages: CopilotMessage[] = [];
  let settled: unknown = 'running';
  const ended = (async (): Promise<unknown> => {
    try {
      for await (const message of proc.messages) messages.push(message);
      return null;
    } catch (error) {
      return error;
    }
  })();
  void ended.then((value) => {
    settled = value;
  });
  const deadline = Date.now() + 60_000;
  while (
    !messages.some((message) => message.kind === 'opened') &&
    settled === 'running' &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(
    messages.some((message) => message.kind === 'opened'),
    `the open was not proven: ${String(settled)}`,
  );
  return { proc, messages, ended, client: () => client, session: () => session };
}

/** Start `command` in the session's shell, in the background, and read back the pid it writes. */
async function startedIn(
  session: CopilotSession,
  dirs: Scratch,
  command: (pidFile: string) => string,
  id: string,
): Promise<number> {
  const pidFile = join(dirs.work, `${id}.pid`);
  await session.rpc.tools.execute({
    name: SHELL,
    arguments: { command: command(pidFile), description: 'scratch', mode: 'async' },
    toolCallId: id,
  });
  return pidWrittenTo(pidFile);
}

/**
 * The first folder of this process's own search path that lists `program`, or null. By the folder's
 * listing: a program the system installs as an alias is listed there and is not a file to stat.
 */
function folderOnPathOf(program: string): string | null {
  const path = Object.entries(process.env).find(([name]) => name.toLowerCase() === 'path')?.[1] ?? '';
  const lists = (folder: string): boolean => {
    try {
      return readdirSync(folder).some((name) => name.toLowerCase() === program.toLowerCase());
    } catch {
      return false;
    }
  };
  return (
    path
      .split(delimiter)
      .filter((folder) => folder !== '')
      .find(lists) ?? null
  );
}

/** The pid a command wrote to `pidFile`, once it has. */
async function pidWrittenTo(pidFile: string): Promise<number> {
  // A cold shell on a loaded host can take most of a minute to run its first command.
  // The shell may still hold the file open while it writes it: a read that is refused then is tried again.
  const written = (): string => {
    try {
      return existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : '';
    } catch {
      return '';
    }
  };
  const deadline = Date.now() + 90_000;
  while (!/^\d+$/.test(written()) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const pid = Number(written());
  assert.ok(Number.isInteger(pid) && pid > 0, `no pid was written to ${pidFile}`);
  return pid;
}

test(
  'before any session, signed in as nobody, the runtime says which hooks it finds and what the managed settings hold, in the shape this host reads',
  { skip, timeout: 120_000 },
  async () => {
    assert.ok(INSTALL.ok);
    const dirs = await scratch();
    const loadedSdk = await sdk();
    const made = createCopilotSessionHome(dirs.base);
    assert.ok(made.ok);
    const client = new loadedSdk.CopilotClient({
      mode: 'empty',
      useLoggedInUser: false,
      baseDirectory: made.value.home,
      workingDirectory: dirs.work,
      logLevel: 'error',
      connection: loadedSdk.RuntimeConnection.forStdio({
        path: INSTALL.value.runtime,
        env: copilotRuntimeEnv(scratchEnv(dirs), made.value.env),
      }),
    });
    await client.start();
    try {
      const discovered = await client.rpc.hooks.discover({ excludeHostHooks: true });
      const managed = await client.rpc.managedSettings.read();
      const answered: { hooks: unknown; errors: unknown } = discovered;
      assert.ok(Array.isArray(answered.hooks), JSON.stringify(discovered));
      assert.ok(Array.isArray(answered.errors), JSON.stringify(discovered));
      for (const hook of discovered.hooks) {
        assert.equal(typeof hook.hookType, 'string', JSON.stringify(hook));
        assert.equal(typeof hook.origin, 'string', JSON.stringify(hook));
        assert.equal(typeof hook.enabled, 'boolean', JSON.stringify(hook));
      }
      assert.ok(typeof managed === 'object' && managed !== null, JSON.stringify(managed));
      // Whatever this machine's policy holds, neither answer is one the look gives up on.
      const look = copilotRuntimePolicyLook({ answer: discovered }, { answer: managed });
      assert.deepEqual(
        look.unread.filter((one) => /this host cannot read/.test(one)),
        [],
      );
    } finally {
      await client.forceStop().catch(() => undefined);
      made.value.remove();
      await removeScratch(dirs);
    }
  },
);

test(
  "the adapter's open proves itself on the runtime, and its close leaves nothing of the session alive, a command its shell still runs included",
  { skip, timeout: 180_000 },
  async () => {
    const dirs = await scratch();
    const run = await adapterOn(dirs);
    try {
      const open = run.messages.find((message) => message.kind === 'opened');
      assert.ok(open?.kind === 'opened');
      assert.deepEqual(
        open.tools.filter((name) => COPILOT_EXCLUDED_TOOLS.includes(name)),
        [],
      );
      assert.equal(open.agentMode, 'interactive');
      const client = run.client();
      const session = run.session();
      assert.ok(client !== null && session !== null);
      const runtime = copilotRuntimePid(client);
      assert.ok(runtime !== null, "the SDK's runtime process member moved; the close could not end the tree");
      const runtimeProcess = await processOf(runtime);
      assert.ok(runtimeProcess !== null, 'control: the runtime is running while the session is open');
      assert.equal(
        onCopilotRuntimeStderr(client, () => undefined),
        true,
        "the SDK's runtime process member holds no standard error to read; the session's lane would stay empty",
      );
      // A command the shell started and still waits on: a grandchild of the runtime.
      const command = await startedIn(
        session,
        dirs,
        (pidFile) =>
          WINDOWS
            ? `$p = Start-Process -FilePath ping -ArgumentList '-n','120','127.0.0.1' -NoNewWindow -PassThru; Set-Content -Path '${pidFile}' -Value $p.Id; $p.WaitForExit()`
            : `sleep 120 & echo $! > '${pidFile}'; wait`,
        'pin-in-tree',
      );
      const commandProcess = await processOf(command);
      assert.ok(commandProcess !== null, 'control: the command is running before the close');
      run.proc.close();
      assert.equal(await run.ended, null);
      assert.equal(
        describeProcesses(await untilEnded([runtimeProcess], GONE_MS)),
        '',
        'the runtime outlived the close',
      );
      assert.equal(
        describeProcesses(await untilEnded([commandProcess], GONE_MS)),
        '',
        'a command the shell still ran outlived the close',
      );
      assert.deepEqual(readdirSync(join(dirs.base, 'sessions')), [], "the session's home was removed");
      assert.ok(
        existsSync(join(dirs.base, 'state', open.sessionId)),
        "the session's state was kept for a resume",
      );
    } finally {
      run.proc.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "what the runtime sends a model names the session's working directory and nothing under the runner's Copilot home; driven by a stub model",
  { skip, timeout: 180_000 },
  async () => {
    const dirs = await scratch();
    const stub = await stubModel(() => ({ text: 'ok' }));
    const run = await adapterOn(dirs, {
      name: 'stub',
      wireApi: 'openai-chat',
      baseUrl: stub.url,
      models: ['stub-model'],
      // No key: a literal placeholder, since the provider takes a string.
      authToken: () => 'placeholder',
    });
    try {
      run.proc.prompt('Say ok.');
      const deadline = Date.now() + 60_000;
      while (stub.requests.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const sent = stub.requests[0];
      assert.ok(sent !== undefined, 'the runtime sent the model nothing');
      // Every message of the request, as text, with one spelling of a path's separators and case.
      const plain = (text: string): string => text.replaceAll('\\', '/').toLowerCase();
      const told = plain(
        sent.messages
          .map((message) =>
            typeof message.content === 'string'
              ? message.content
              : Array.isArray(message.content)
                ? (message.content as { text?: unknown }[])
                    .map((part) => (typeof part.text === 'string' ? part.text : ''))
                    .join('\n')
                : '',
          )
          .join('\n'),
      );
      assert.ok(told.length > 0, 'the request carried no text to read');
      assert.ok(
        told.includes(plain(dirs.work)),
        "the model was not told the session's working directory, and its file tools take only absolute paths",
      );
      assert.equal(
        told.includes(plain(dirs.base)),
        false,
        "the model was told of a folder under the runner's Copilot home",
      );
    } finally {
      run.proc.close();
      await run.ended;
      await stub.close();
      await removeScratch(dirs);
    }
  },
);

test(
  "the adapter's close ends a command a turn's shell call started in the background and the turn then left running; driven by a stub model",
  { skip, timeout: 240_000 },
  async () => {
    const dirs = await scratch();
    const pidFile = join(dirs.work, 'turn-background.pid');
    const command = WINDOWS
      ? `$p = Start-Process -FilePath ping -ArgumentList '-n','120','127.0.0.1' -NoNewWindow -PassThru; Set-Content -Path '${pidFile}' -Value $p.Id; $p.WaitForExit()`
      : `sleep 120 & echo $! > '${pidFile}'; wait`;
    // The stub's script: the session's model starts one command in the shell's background mode, then answers.
    const stub = await stubModel((request) => {
      if (request.messages.at(-1)?.role === 'tool') return { text: 'started' };
      return stubRequestText(request).includes('RUN-IN-BACKGROUND')
        ? {
            toolCalls: [
              {
                id: 'call_background',
                name: SHELL,
                arguments: { command, description: 'background', mode: 'async' },
              },
            ],
          }
        : { text: 'ok' };
    });
    // The runtime runs its shell tool in PowerShell 7 where the machine has one, and that shell leaves at
    // once when the runtime ends it, with its command still running: so the folder that holds one goes on
    // the scratch PATH, where one is found. Windows PowerShell, the only shell the scratch PATH names
    // otherwise, stays until the tree is ended, and hides what this test is for.
    const env = scratchEnv(dirs);
    const newer = WINDOWS ? folderOnPathOf('pwsh.exe') : null;
    if (newer !== null) env['PATH'] = `${newer};${env['PATH'] ?? ''}`;
    const run = await adapterOn(
      dirs,
      {
        name: 'stub',
        wireApi: 'openai-chat',
        baseUrl: stub.url,
        models: ['stub-model'],
        // No key: a literal placeholder, since the provider takes a string.
        authToken: () => 'placeholder',
      },
      env,
    );
    let started: TableProcess | null = null;
    try {
      run.proc.prompt('RUN-IN-BACKGROUND');
      started = await processOf(await pidWrittenTo(pidFile));
      // The turn has given its answer and left the command running: what a close then meets.
      const answered = (): boolean =>
        run.messages.some(
          (message) =>
            message.kind === 'event' &&
            message.event.type === 'assistant.message' &&
            (message.event.data as { content?: unknown } | undefined)?.content === 'started',
        );
      const deadline = Date.now() + 60_000;
      while (!answered() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(answered(), `the turn gave no answer; the stub saw ${stub.requests.length} request(s)`);
      const client = run.client();
      const runtime = client === null ? null : copilotRuntimePid(client);
      assert.ok(runtime !== null, 'the runtime process is not there to watch end');
      const runtimeProcess = await processOf(runtime);
      assert.ok(runtimeProcess !== null, 'the runtime process is not there to watch end');
      assert.ok(
        started !== null && (await stillRunning([started])).length === 1,
        'control: the command is running before the close',
      );
      run.proc.close();
      assert.equal(await run.ended, null);
      assert.equal(
        describeProcesses(await untilEnded([runtimeProcess], GONE_MS)),
        '',
        'the runtime outlived the close',
      );
      assert.equal(
        describeProcesses(await untilEnded([started], GONE_MS)),
        '',
        'a command the turn left running in the background outlived the close',
      );
    } finally {
      run.proc.close();
      if (started !== null) {
        await endStillRunning([started]);
        await untilEnded([started], GONE_MS).catch(() => []);
      }
      await stub.close();
      await removeScratch(dirs);
    }
  },
);

test(
  'the residual: a command detached from its shell on purpose is in no process tree of the session, and outlives the close',
  {
    skip: skip || (WINDOWS ? false : 'pinned where a detached start leaves its parent at once: Windows'),
    timeout: 180_000,
  },
  async () => {
    const dirs = await scratch();
    const run = await adapterOn(dirs);
    let detached: TableProcess | null = null;
    try {
      const session = run.session();
      assert.ok(session !== null);
      // Detached the way an agent detaches one: started by a shell that then exits, so its parent is gone
      // and no walk of the session's tree reaches it. The launching shell is its own short-lived process,
      // so whether the session's shell has exited by the close does not decide the result.
      const detachedPid = await startedIn(
        session,
        dirs,
        (pidFile) => {
          const launch = `$p = Start-Process -FilePath ping -ArgumentList '-n','120','127.0.0.1' -WindowStyle Hidden -PassThru; Set-Content -Path '${pidFile}' -Value $p.Id`;
          return `powershell -NoProfile -EncodedCommand ${Buffer.from(launch, 'utf16le').toString('base64')}`;
        },
        'pin-detached',
      );
      detached = await processOf(detachedPid);
      assert.ok(detached !== null, 'control: the detached command is running');
      // The precondition the residual names: the command's own parent has exited before the close. The
      // process that started it is the holder of its parent's id that started no later than it did.
      const deadline = Date.now() + 60_000;
      let launcher = parentIn(detached, await readTable());
      while (launcher !== null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        launcher = parentIn(detached, await readTable());
      }
      assert.ok(
        launcher === null,
        `the detached command's launching shell did not exit: ${launcher === null ? '' : describeProcesses([launcher])}`,
      );
      const client = run.client();
      const runtime = client === null ? null : copilotRuntimePid(client);
      assert.ok(runtime !== null, 'the runtime process is not there to watch end');
      const runtimeProcess = await processOf(runtime);
      assert.ok(runtimeProcess !== null, 'the runtime process is not there to watch end');
      run.proc.close();
      await run.ended;
      // The close has ended the runtime and its whole tree once the runtime itself is gone.
      assert.equal(
        describeProcesses(await untilEnded([runtimeProcess], GONE_MS)),
        '',
        'the runtime outlived the close, so the tree was not ended yet',
      );
      assert.equal(
        (await stillRunning([detached])).length,
        1,
        'a detached command now ends with the session: the residual the docs name is gone',
      );
    } finally {
      if (detached !== null) {
        await endStillRunning([detached]);
        await untilEnded([detached], GONE_MS).catch(() => []);
      }
      run.proc.close();
      await removeScratch(dirs);
    }
  },
);
