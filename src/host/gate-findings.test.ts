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
import { CODEX_TOOL_FAMILIES, COPILOT_TOOL_FAMILIES, PI_TOOL_FAMILIES, localGate } from '../gate/local.js';
import { codexShellDialect } from '../gate/tool-kind.js';
import { createCodexSessionGate } from './codex-gate.js';
import { COPILOT_HOOK_REASON, createCopilotSessionGate } from './copilot-gate.js';
import { nodePathResolver } from './paths.js';
import { createPiSessionGate } from './pi-gate.js';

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
