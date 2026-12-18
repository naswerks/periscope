/**
 * What the host's own gate found reaches the decider through every runtime's gate. Each session gate is built as the
 * host builds it for its runtime, handed a local gate built with that runtime's options, and asked about one shell call
 * that pushes. The decider is asked once, and the request it is asked with carries `localFindings`, the gate's own rule
 * first. A finding is observation: the call is allowed as the decider says.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';

import type { JsonObject } from '../control/frames.js';
import type { HookInput, HookJSONOutput } from './agent-process.js';
import type { Decider, DecisionRequest, LocalFinding, ShellDialect } from '../gate/decision.js';
import { permissionHooks } from '../gate/gate.js';
import {
  HOOK_CHANNEL_VARIABLE,
  HOOK_EXCHANGE_VERSION,
  HOOK_TOKEN_VARIABLE,
  readHookAnswer,
} from '../gate/hook-exchange.js';
import type { LocalGate, LocalGateOptions } from '../gate/local.js';
import {
  CODEX_TOOL_FAMILIES,
  COPILOT_TOOL_FAMILIES,
  OPENCODE_TOOL_FAMILIES,
  PI_TOOL_FAMILIES,
  QWEN_TOOL_FAMILIES,
  localGate,
  mergedFindings,
} from '../gate/local.js';
import { MAX_LOCAL_FINDINGS } from '../gate/decision.js';
import { codexShellDialect } from '../gate/tool-kind.js';
import { createCodexSessionGate } from './codex-gate.js';
import { COPILOT_HOOK_REASON, createCopilotSessionGate } from './copilot-gate.js';
import { createOpencodeSessionGate } from './opencode-gate.js';
import { nodePathResolver } from './paths.js';
import { createPiSessionGate } from './pi-gate.js';
import { createQwenSessionGate } from './qwen-gate.js';

const WORK = process.platform === 'win32' ? 'C:/work/session' : '/work/session';
const PUSH = ['git', 'push', 'origin', 'main'].join(' ');
const FOUND: readonly LocalFinding[] = [{ rule: 'git-push', reading: 'posix' }];

/** The local gate the host builds for a session, with the runtime's own options beside the common ones. */
function hostGate(runtime: Partial<LocalGateOptions>): LocalGate {
  return localGate({
    workspaceRoot: WORK,
    resolve: nodePathResolver,
    protectedPaths: [],
    home: WORK,
    ...runtime,
  });
}

/** A decider that records each request it is asked with and allows it. */
function recording(): { readonly decide: Decider; readonly asked: DecisionRequest[] } {
  const asked: DecisionRequest[] = [];
  return {
    asked,
    decide: (request) => {
      asked.push(request);
      return Promise.resolve({ behavior: 'allow' });
    },
  };
}

const quiet = { onOutcome: () => undefined, onDegrade: () => undefined, onSpawnDegrades: () => undefined };
const TIMINGS = { decisionTimeoutMs: 5_000, holdAfterMs: 4_000 };

/**
 * The one request the decider was asked with carries the gate's findings: the push under a POSIX shell's reading, and
 * under the grammar the request names too when that is another.
 */
function carriesTheFindings(
  asked: readonly DecisionRequest[],
  runtime: string,
  dialect: ShellDialect = 'posix',
): void {
  assert.equal(asked.length, 1, `${runtime}: the push was asked about once`);
  assert.equal(asked[0]?.runtime, runtime);
  assert.deepEqual(
    asked[0]?.localFindings,
    dialect === 'posix' ? FOUND : [...FOUND, { rule: 'git-push', reading: dialect }],
    `${runtime}: the request names what the host's own gate found, its own rule first`,
  );
}

/** Ask a hook channel about one call, as the runtime's hook process does. */
function askChannel(address: string, token: string, runtime: string, event: JsonObject): Promise<unknown> {
  return new Promise((settle) => {
    const socket = connect(address);
    let answer = '';
    socket.on('connect', () =>
      socket.write(
        `${JSON.stringify({ v: HOOK_EXCHANGE_VERSION, kind: 'decide', token, nonce: 'nonce', runtime, event })}\n`,
      ),
    );
    socket.on('data', (chunk: Buffer) => (answer += chunk.toString('utf8')));
    socket.on('close', () => settle(readHookAnswer(answer.trim(), token, 'nonce')));
    socket.on('error', () => settle(null));
  });
}

test('claude: a boundary shell call through its PreToolUse gate reaches the decider with what the local gate found', async () => {
  const { decide, asked } = recording();
  const hooks = permissionHooks({
    sessionKey: 'k',
    decide,
    onOutcome: () => undefined,
    localGate: hostGate({ resolvesAgainstCallCwd: true }),
    ...TIMINGS,
  });
  const handler = hooks.PreToolUse?.[0]?.hooks[0] as unknown as (
    input: HookInput,
    toolUseId: string,
    options: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>;
  const input = {
    hook_event_name: 'PreToolUse',
    session_id: 'session-1',
    transcript_path: `${WORK}/t.jsonl`,
    cwd: WORK,
    tool_name: 'Bash',
    tool_input: { command: PUSH },
    tool_use_id: 'toolu_1',
  } as unknown as HookInput;
  await handler(input, 'toolu_1', { signal: new AbortController().signal });
  carriesTheFindings(asked, 'claude');
});

test('codex: a boundary shell call through its hook channel reaches the decider with what the local gate found', async () => {
  const { decide, asked } = recording();
  const gate = createCodexSessionGate({
    sessionKey: 'k',
    cwd: WORK,
    decide,
    localGate: hostGate({
      toolFamilies: CODEX_TOOL_FAMILIES,
      readsShellDialect: true,
      checksShellCwd: true,
      resolvesAgainstCallCwd: true,
    }),
    ...TIMINGS,
    hooksPath: `${WORK}/codex-home/hooks.json`,
    version: 'test',
    ...quiet,
  });
  try {
    assert.equal((await gate.ready()).ok, true, 'the hook channel listens');
    const address = gate.env[HOOK_CHANNEL_VARIABLE] ?? '';
    const token = gate.env[HOOK_TOKEN_VARIABLE] ?? '';
    await askChannel(address, token, 'codex', {
      session_id: 'codex-session',
      turn_id: 'turn-1',
      cwd: WORK,
      hook_event_name: 'PreToolUse',
      model: 'gpt-test',
      permission_mode: 'default',
      tool_name: 'Bash',
      tool_input: { command: PUSH },
      tool_use_id: 'call_1',
    });
    // Codex runs its shell in PowerShell on Windows, so its gate reads the command that way too there.
    carriesTheFindings(asked, 'codex', codexShellDialect(process.platform));
  } finally {
    gate.close();
  }
});

test('pi: a boundary shell call through its extension channel reaches the decider with what the local gate found', async () => {
  const { decide, asked } = recording();
  const gate = createPiSessionGate({
    sessionKey: 'k',
    cwd: WORK,
    decide,
    localGate: hostGate({
      toolFamilies: PI_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    }),
    ...TIMINGS,
    version: 'test',
    ...quiet,
  });
  try {
    assert.equal((await gate.ready()).ok, true, 'the extension channel listens');
    gate.identify('pi-session');
    await askChannel(gate.address, gate.token, 'pi', {
      toolName: 'bash',
      toolCallId: 'call_1',
      input: { command: PUSH },
    });
    carriesTheFindings(asked, 'pi');
  } finally {
    gate.close();
  }
});

/** A Copilot session's gate, as the host builds it. */
function copilotGate(decide: Decider) {
  return createCopilotSessionGate({
    sessionKey: 'k',
    cwd: WORK,
    decide,
    localGate: hostGate({
      toolFamilies: COPILOT_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    }),
    ...TIMINGS,
    servers: [],
    ...quiet,
    probeId: () => 'fixed',
  });
}

/** Copilot's pre-tool hook announcing one `bash` call, and the permission request under its id. */
const copilotCall = (announced: string, requested: string) =>
  ({
    hooked: {
      sessionId: 'main',
      toolCallId: 'call_1',
      toolName: 'bash',
      toolArgs: { command: announced },
      workingDirectory: WORK,
    },
    request: {
      kind: 'hook',
      toolCallId: 'call_1',
      toolName: 'bash',
      toolArgs: { command: requested },
      hookMessage: COPILOT_HOOK_REASON,
      workingDirectory: WORK,
    },
  }) as const;

test("copilot: a boundary shell call through its hook, on the hook's one reading, reaches the decider with what the local gate found", async () => {
  const { decide, asked } = recording();
  const gate = copilotGate(decide);
  const call = copilotCall(PUSH, PUSH);
  gate.preToolUse(call.hooked);
  assert.deepEqual(await gate.decide(call.request as never), { kind: 'approve-once' });
  carriesTheFindings(asked, 'copilot');
});

test('regression: qwen-code: a boundary shell call through its session gate reaches the decider with what the local gate found', async () => {
  const { decide, asked } = recording();
  const gate = createQwenSessionGate({
    sessionKey: 'k',
    cwd: WORK,
    decide,
    localGate: hostGate({
      toolFamilies: QWEN_TOOL_FAMILIES,
      readsShellDialect: true,
      checksShellDirectory: true,
      resolvesAgainstCallCwd: true,
    }),
    ...TIMINGS,
    askRules: ['run_shell_command'],
    ...quiet,
    platform: 'linux',
  });
  gate.identify('qwen-session');
  gate.spawnedWith({ SHELL: '/bin/bash' });
  const answered = await gate.decide(
    {
      subtype: 'can_use_tool',
      tool_name: 'run_shell_command',
      tool_use_id: 'call_1',
      input: { command: PUSH },
      permission_suggestions: null,
      blocked_path: null,
    },
    new AbortController().signal,
  );
  assert.deepEqual(answered, { response: { behavior: 'allow' } });
  carriesTheFindings(asked, 'qwen-code');
});

test("regression: opencode: a boundary shell call held at the server's pre-call hook reaches the decider with what the local gate found", async () => {
  const { decide, asked } = recording();
  const gate = createOpencodeSessionGate({
    sessionKey: 'k',
    cwd: WORK,
    decide,
    localGate: hostGate({
      toolFamilies: OPENCODE_TOOL_FAMILIES,
      readsShellDialect: true,
      checksShellCwd: true,
      resolvesAgainstCallCwd: true,
      resolvesWritesAgainstCallCwd: true,
    }),
    ...TIMINGS,
    servers: [],
    ...quiet,
  });
  gate.identify('ses_main');
  gate.useShell('/bin/bash');
  const answered = await gate.decideHeld({
    tool: 'shell',
    sessionID: 'ses_main',
    callId: 'call_1',
    input: { command: PUSH },
  });
  assert.deepEqual(answered, { decision: 'once' });
  carriesTheFindings(asked, 'opencode');
});

test('regression: copilot: a call whose request carries other arguments than its hook announced reaches the decider with what either reading found', async () => {
  const { decide, asked } = recording();
  const gate = copilotGate(decide);
  // The hook announced a status; the request under its id pushes. The call is decided on the hook's arguments, and the
  // host's own gate reads both, so the push is asked about and named.
  const call = copilotCall('git status', PUSH);
  gate.preToolUse(call.hooked);
  assert.deepEqual(await gate.decide(call.request as never), { kind: 'approve-once' });
  assert.deepEqual(asked[0]?.toolInput, { command: 'git status' }, "decided on the hook's arguments");
  carriesTheFindings(asked, 'copilot');
});

test("copilot: both readings' rules are named, the hook's first, and a rule both readings find under one grammar is named once", async () => {
  const { decide, asked } = recording();
  const gate = copilotGate(decide);
  const merge = ['gh', 'pr', 'merge', '5'].join(' ');
  const call = copilotCall(PUSH, `${PUSH} && ${merge}`);
  gate.preToolUse(call.hooked);
  assert.deepEqual(await gate.decide(call.request as never), { kind: 'approve-once' });
  assert.deepEqual(asked[0]?.localFindings, [
    { rule: 'git-push', reading: 'posix' },
    { rule: 'gh-pr-merge', reading: 'posix' },
  ]);
});

test('the findings of several readings are each rule and reading once, the first reading first, and never past MAX_LOCAL_FINDINGS', () => {
  // A real call cannot reach the cap: six boundary rules under at most three grammars is eighteen findings. Two readings
  // of twenty distinct rules each stand in for a gate with more, so the cap's choice is held: the first reading is the
  // one the gate's answer comes from, so all of its rules are kept, and the second reading's last ones are dropped.
  const reading = (prefix: string): LocalFinding[] =>
    Array.from({ length: 20 }, (_, i) => ({ rule: `${prefix}-${i}`, reading: 'posix' as const }));
  const first = reading('first');
  const second = reading('second');
  const merged = mergedFindings([first, second]);
  assert.equal(merged.length, MAX_LOCAL_FINDINGS, 'the merged list stops at the cap');
  assert.deepEqual(merged.slice(0, 20), first, "the answer's reading's rules lead, all of them");
  assert.deepEqual(
    merged.slice(20),
    second.slice(0, MAX_LOCAL_FINDINGS - 20),
    'the next reading fills what is left',
  );
  assert.deepEqual(
    mergedFindings([FOUND, FOUND, [{ rule: 'git-push', reading: 'powershell' }]]),
    [...FOUND, { rule: 'git-push', reading: 'powershell' }],
    'one rule found twice under one grammar is named once; under another grammar it is a finding of its own',
  );
});
