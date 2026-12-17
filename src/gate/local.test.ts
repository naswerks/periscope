/**
 * The host's own gate, composed: with the controller unreachable, a boundary-crossing call is
 * refused locally.
 *
 * The instrument needs an inconclusive state, or it manufactures one of its two answers. A probe
 * that asserts "the decider was never called" passes just as well when the decider was never wired,
 * when the tool name was never in a gated family, or when the harness silently did nothing. So every
 * offline assertion here is preceded by a positive control on the same harness: the decider is
 * reachable when the local gate has no opinion. Only then does its absence mean what it looks like.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { HookInput, HookJSONOutput } from '../host/agent-process.js';
import type { DecisionRequest } from './decision.js';
import type { GateOutcome } from './outcome.js';
import { gateTransitions } from './outcome.js';
import { permissionHooks } from './gate.js';
import {
  CODEX_TOOL_FAMILIES,
  COPILOT_TOOL_FAMILIES,
  PI_TOOL_FAMILIES,
  QWEN_TOOL_FAMILIES,
  localFindingsOf,
  localGate,
} from './local.js';
import type { LocalGate } from './local.js';

const WORKSPACE = 'C:/repo';
const CREDENTIALS = 'C:/Users/agent/.claude';

const fakeResolve = (candidate: string): string => {
  const unified = candidate.replace(/\\/g, '/');
  const rooted = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified) ? unified : `C:/work/${unified}`;
  const drive = /^[A-Za-z]:\//.test(rooted) ? rooted.slice(0, 3) : '/';
  const segments: string[] = [];
  for (const segment of rooted.slice(drive.length).split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return drive + segments.join('/');
};

const gate = localGate({ workspaceRoot: WORKSPACE, resolve: fakeResolve, protectedPaths: [CREDENTIALS] });

const request = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
  toolName: 'Bash',
  toolUseId: 'toolu_1',
  toolInput: { command: 'git status' },
  sessionId: 'session-1',
  sessionKey: 'handle-1',
  cwd: WORKSPACE,
  agentId: null,
  agentType: null,
  ...overrides,
});

// ---------------------------------------------------------------------------
// The local gate on its own
// ---------------------------------------------------------------------------

test('a shell call it has no objection to gets no local opinion at all', () => {
  assert.equal(gate(request()), null);
});

test('a tool outside every declared family gets no local opinion', () => {
  assert.equal(gate(request({ toolName: 'WebFetch', toolInput: { url: 'https://example.com' } })), null);
});

test('a boundary command is refused locally, by name', () => {
  const found = gate(request({ toolInput: { command: 'git push origin main' } }));
  assert.equal(found?.reason, 'shell-boundary-command');
});

test('a shell call with no command refuses rather than being read as an empty one', () => {
  assert.equal(gate(request({ toolInput: {} }))?.reason, 'shell-command-missing');
});

test('regression: a Monitor command is read as a shell command, so a push it would run is refused locally, by name', () => {
  const monitor = (toolInput: Record<string, unknown>): DecisionRequest =>
    request({ toolName: 'Monitor', toolInput: { description: 'watch', timeout_ms: 60_000, ...toolInput } });
  assert.equal(gate(monitor({ command: 'git push origin main' }))?.reason, 'shell-boundary-command');
  assert.equal(gate(monitor({ command: 'tail -f build.log' })), null, 'an ordinary command gets no opinion');
  assert.equal(
    gate(monitor({ command: `cat ${CREDENTIALS}/token` }))?.reason,
    gate(request({ toolInput: { command: `cat ${CREDENTIALS}/token` } }))?.reason,
    'a Monitor command naming a protected path refuses as the same Bash command does',
  );
  // A Monitor that watches a socket runs no command: no shell opinion, and not a missing command.
  assert.equal(gate(monitor({ ws: { url: 'wss://example.invalid/events' } })), null);
  // Only Monitor watches a socket. Any other shell tool's call that carries one and no command has
  // nothing to classify, and is refused as the missing command it is.
  assert.equal(
    gate(request({ toolName: 'Bash', toolInput: { ws: { url: 'wss://example.invalid/events' } } }))?.reason,
    'shell-command-missing',
  );
  for (const [families, tool] of [
    [CODEX_TOOL_FAMILIES, 'Bash'],
    [COPILOT_TOOL_FAMILIES, 'powershell'],
    [QWEN_TOOL_FAMILIES, 'monitor'],
    [PI_TOOL_FAMILIES, 'bash'],
  ] as const) {
    const other = localGate({
      workspaceRoot: WORKSPACE,
      resolve: fakeResolve,
      protectedPaths: [CREDENTIALS],
      toolFamilies: families,
    });
    assert.equal(
      other(request({ toolName: tool, toolInput: { ws: { url: 'wss://example.invalid/events' } } }))?.reason,
      'shell-command-missing',
      `${tool} with a socket and no command skipped every shell check`,
    );
  }
  // Control: with neither a command nor a socket it is the missing command it always was.
  assert.equal(gate(monitor({}))?.reason, 'shell-command-missing');
});

test('a publishing tool may read and save anywhere but in credential material: every path its input names is held to the protected set alone', () => {
  const artifact = (toolInput: Record<string, unknown>): DecisionRequest =>
    request({ toolName: 'Artifact', toolInput });
  const secret = `${CREDENTIALS}/.credentials.json`;
  for (const [what, toolInput] of [
    ['the page it publishes', { file_path: secret }],
    [
      'a file it uploads',
      { url: 'https://example.invalid/a', asset: true, file_paths: ['C:/work/a.png', secret] },
    ],
    ['a supporting file, by its source', { file_path: 'C:/work/page.html', files: { 'data.json': secret } }],
    [
      'a supporting file, by its from',
      { file_path: 'C:/work/page.html', files: { 'a.js': { from: secret } } },
    ],
    ['a supporting file in a list', { file_path: 'C:/work/page.html', files: [{ path: secret }] }],
    [
      'a relative source under a protected root',
      { file_path: 'C:/work/page.html', root: CREDENTIALS, files: { 'a.json': '.credentials.json' } },
    ],
    [
      'the directory a fetched file is saved into',
      { action: 'read', path: 'index.html', out_dir: CREDENTIALS },
    ],
  ] as const) {
    assert.equal(gate(artifact(toolInput))?.reason, 'credential-path-denied', what);
  }
  // Control: none of these names a protected path, and the workspace does not bound them.
  for (const toolInput of [
    { file_path: 'C:/elsewhere/page.html' },
    { file_path: 'C:/work/page.html', files: { 'a.js': 'assets/a.js', gone: null } },
    {
      file_path: 'C:/work/page.html',
      files: { 'a.js': { artifact: 'https://example.invalid/b', path: 'a.js' } },
    },
    { action: 'read', path: 'index.html', out_dir: 'C:/elsewhere/saved' },
    { action: 'list' },
    {},
  ]) {
    assert.equal(gate(artifact(toolInput)), null, JSON.stringify(toolInput));
  }
  // A family that names no such tool gives a call of that name no opinion.
  const without = localGate({
    workspaceRoot: WORKSPACE,
    resolve: fakeResolve,
    protectedPaths: [CREDENTIALS],
    toolFamilies: CODEX_TOOL_FAMILIES,
  });
  assert.equal(without(artifact({ file_path: secret })), null);
});

test('a write outside the workspace refuses', () => {
  const found = gate(request({ toolName: 'Write', toolInput: { file_path: 'C:/elsewhere/x.txt' } }));
  assert.equal(found?.reason, 'path-escapes-root');
});

test('regression: a read of the credential path refuses — reads are jailed too', () => {
  const found = gate(
    request({ toolName: 'Read', toolInput: { file_path: `${CREDENTIALS}/.credentials.json` } }),
  );
  assert.equal(found?.reason, 'credential-path-denied');
});

test('a read of ordinary source flows', () => {
  assert.equal(gate(request({ toolName: 'Read', toolInput: { file_path: 'C:/repo/src/a.ts' } })), null);
});

test('a read outside the workspace flows: reads stop only at credential material', () => {
  const installed = 'C:/Program Files/nodejs/node_modules/tool/dist/index.js';
  assert.equal(gate(request({ toolName: 'Read', toolInput: { file_path: installed } })), null);
  // control: the same path as a write is still refused, so the jail is in force and only reads left it.
  assert.equal(
    gate(request({ toolName: 'Write', toolInput: { file_path: installed } }))?.reason,
    'path-escapes-root',
  );
});

test('a read of the credential path in another case still refuses', () => {
  const found = gate(
    request({ toolName: 'Read', toolInput: { file_path: 'c:/USERS/Agent/.CLAUDE/.credentials.json' } }),
  );
  assert.equal(found?.reason, 'credential-path-denied');
});

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

test('a search under a protected path refuses', () => {
  const found = gate(
    request({ toolName: 'Grep', toolInput: { pattern: 'token', path: `${CREDENTIALS}/sub` } }),
  );
  assert.equal(found?.reason, 'credential-path-denied');
});

test('a search whose root holds a protected path refuses, because the search would read it', () => {
  const found = gate(request({ toolName: 'Grep', toolInput: { pattern: 'token', path: 'C:/Users/agent' } }));
  assert.equal(found?.reason, 'credential-path-denied');
  assert.match(found?.detail ?? '', /a search under/);
});

test('a search elsewhere flows, with the workspace as its root when it names none', () => {
  assert.equal(gate(request({ toolName: 'Grep', toolInput: { pattern: 'token' } })), null);
  assert.equal(
    gate(
      request({ toolName: 'Grep', toolInput: { pattern: 'gh pr merge', path: 'C:/Program Files/nodejs' } }),
    ),
    null,
  );
  assert.equal(gate(request({ toolName: 'Glob', toolInput: { pattern: '**/*.md' } })), null);
});

test('a glob pattern that names a protected place refuses, absolute or climbing', () => {
  assert.equal(
    gate(request({ toolName: 'Glob', toolInput: { pattern: `${CREDENTIALS}/**` } }))?.reason,
    'credential-path-denied',
  );
  assert.equal(
    gate(request({ toolName: 'Glob', toolInput: { pattern: '../Users/agent/.claude/*' } }))?.reason,
    'credential-path-denied',
  );
});

test("a search's paths is a root when it is one string, as each entry of a list is; any other shape names no root", () => {
  const search = (paths: unknown): ReturnType<typeof gate> =>
    gate(request({ toolName: 'Grep', toolInput: { pattern: 'token', paths } }));
  assert.equal(search(`${CREDENTIALS}/sub`)?.reason, 'credential-path-denied');
  assert.equal(
    search('C:/Users/agent')?.reason,
    'credential-path-denied',
    'a root that holds a protected path',
  );
  assert.equal(search([`${CREDENTIALS}/sub`])?.reason, 'credential-path-denied');
  assert.equal(search('C:/Program Files/nodejs'), null);
  // A shape that is neither names no root: the workspace alone is judged, as with no `paths` at all.
  assert.equal(search(42), null);
  assert.equal(search({ first: CREDENTIALS }), null);
});

test('a workspace that holds a protected path refuses a search that names no root', () => {
  const home = localGate({
    workspaceRoot: 'C:/Users/agent',
    resolve: fakeResolve,
    protectedPaths: [CREDENTIALS],
  });
  assert.equal(
    home(request({ toolName: 'Grep', toolInput: { pattern: 'token' } }))?.reason,
    'credential-path-denied',
  );
});

// ---------------------------------------------------------------------------
// Home-directory forms in a shell command
// ---------------------------------------------------------------------------

const homed = localGate({
  workspaceRoot: WORKSPACE,
  resolve: fakeResolve,
  protectedPaths: [CREDENTIALS],
  home: 'C:/Users/agent',
});

test('a shell command naming a protected path through a home-directory form refuses', () => {
  for (const command of [
    'cat ~/.claude/.credentials.json',
    'cat "$HOME/.claude/.credentials.json"',
    'cat ${HOME}/.claude/x',
    'Get-Content $env:USERPROFILE\\.claude\\x',
    'type %USERPROFILE%\\.claude\\x',
  ]) {
    assert.equal(homed(request({ toolInput: { command } }))?.reason, 'credential-path-denied', command);
  }
});

test("a home form in PowerShell's braced spelling refuses as the bare spelling does", () => {
  for (const command of ['Get-Content ${env:USERPROFILE}\\.claude\\x', 'Get-Content ${env:HOME}/.claude/x']) {
    assert.equal(homed(request({ toolInput: { command } }))?.reason, 'credential-path-denied', command);
  }
});

test("regression: the session's spawn environment is read at each decision, so a variable told after the gate was built is spelled out", () => {
  // The gate is built before a runtime's process starts, and the runtime's own variables exist only then.
  let env: Readonly<Record<string, string>> = {};
  const told = localGate({
    workspaceRoot: WORKSPACE,
    resolve: fakeResolve,
    protectedPaths: [CREDENTIALS],
    spawnEnv: () => env,
  });
  const reading = request({ toolInput: { command: 'cat "$AGENT_HOME/.credentials.json"' } });
  assert.equal(told(reading), null, 'no variable is known yet, so nothing names the protected path');
  env = { AGENT_HOME: CREDENTIALS };
  assert.equal(told(reading)?.reason, 'credential-path-denied');
  // Both readings of a `cmd` command see the variables: the raw text and the caret-stripped one.
  const cmd = localGate({
    workspaceRoot: WORKSPACE,
    resolve: fakeResolve,
    protectedPaths: [CREDENTIALS],
    readsShellDialect: true,
    spawnEnv: () => env,
  });
  assert.equal(
    cmd(request({ shellDialect: 'cmd', toolInput: { command: 'ty^pe "%AGENT_HOME%\\.credentials.json"' } }))
      ?.reason,
    'credential-path-denied',
  );
});

test('a shell command naming a protected drive path from the root, as a POSIX shell on Windows writes it, refuses', () => {
  for (const command of [
    'cat /c/Users/agent/.claude/.credentials.json',
    'cat /C/Users/Agent/.claude/.credentials.json',
    'cat /cygdrive/c/Users/agent/.claude/.credentials.json',
    'wsl cat /mnt/c/Users/agent/.claude/.credentials.json',
    'tar -C /c/Users/agent -czf out.tgz .claude/.credentials.json /c/Users/agent/.claude',
  ]) {
    assert.equal(gate(request({ toolInput: { command } }))?.reason, 'credential-path-denied', command);
  }
  // Control: the same spellings of a place that is not protected are no credential matter.
  assert.equal(gate(request({ toolInput: { command: 'cat /c/repo/notes.txt' } })), null);
  assert.equal(gate(request({ toolInput: { command: 'ls /c/Users/agent/Documents' } })), null);
});

test('control: the expansion is what refuses; with no home known the same command has no credential opinion', () => {
  assert.equal(gate(request({ toolInput: { command: 'cat ~/.claude/.credentials.json' } })), null);
  assert.equal(homed(request({ toolInput: { command: 'cat ~/notes.txt' } })), null);
});

test('the credential check runs before the boundary check, so the reader gets the graver answer', () => {
  const found = gate(request({ toolInput: { command: `git push origin main # ${CREDENTIALS}/x` } }));
  assert.equal(found?.reason, 'credential-path-denied');
});

test('an embedder may state its own tool families', () => {
  const custom = localGate({
    workspaceRoot: WORKSPACE,
    resolve: fakeResolve,
    protectedPaths: [],
    toolFamilies: { write: ['Deploy'], read: [], shell: [] },
  });
  assert.equal(
    custom(request({ toolName: 'Deploy', toolInput: { path: 'C:/elsewhere' } }))?.reason,
    'path-escapes-root',
  );
  assert.equal(custom(request({ toolName: 'Write', toolInput: { file_path: 'C:/elsewhere' } })), null);
});

// ---------------------------------------------------------------------------
// Composed into the gate, with the controller unreachable.
// ---------------------------------------------------------------------------

interface Harness {
  readonly run: (input?: HookInput) => Promise<HookJSONOutput>;
  readonly outcomes: GateOutcome[];
  readonly asked: string[];
}

/**
 * The gate, wired to a decider that records every question and then fails the way an unreachable
 * controller fails. `asked` is the instrument: a decider that is reached leaves a mark.
 */
function harness(options: { withLocalGate: boolean }): Harness {
  const outcomes: GateOutcome[] = [];
  const asked: string[] = [];
  const registrations = permissionHooks({
    sessionKey: 'handle-1',
    decide: async (decisionRequest) => {
      asked.push(decisionRequest.toolName);
      throw new Error('the controller is unreachable');
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    decisionTimeoutMs: 5_000,
    holdAfterMs: 5_000,
    ...(options.withLocalGate ? { localGate: gate } : {}),
  });
  const handler = registrations.PreToolUse?.[0]?.hooks[0] as unknown as (
    input: HookInput,
    toolUseId: string | undefined,
    hookOptions: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>;
  assert.ok(handler, 'the gate registered no handler');

  return {
    outcomes,
    asked,
    run: (input = preToolUse()) => handler(input, 'toolu_1', { signal: new AbortController().signal }),
  };
}

const preToolUse = (toolInput: unknown = { command: 'git status' }, toolName = 'Bash'): HookInput =>
  ({
    hook_event_name: 'PreToolUse',
    session_id: 'session-1',
    transcript_path: '/tmp/t.jsonl',
    cwd: WORKSPACE,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_1',
  }) as unknown as HookInput;

const denies = (output: HookJSONOutput): boolean =>
  'hookSpecificOutput' in output &&
  output.hookSpecificOutput?.hookEventName === 'PreToolUse' &&
  'permissionDecision' in output.hookSpecificOutput &&
  output.hookSpecificOutput.permissionDecision === 'deny';

const reasonOf = (output: HookJSONOutput): string => {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  return specific !== undefined && 'permissionDecisionReason' in specific
    ? (specific.permissionDecisionReason ?? '')
    : '';
};

test('control: the decider is reached when the local gate has no opinion', async () => {
  // Without this the next test proves nothing: "the decider was never called" is also what a
  // never-wired decider looks like.
  const { run, asked } = harness({ withLocalGate: true });
  await run(preToolUse({ command: 'git status' }));
  assert.deepEqual(asked, ['Bash'], 'the decider was never reachable, so its absence below means nothing');
});

test('regression: a boundary call is escalated — the controller can hold it; an unreachable one refuses it', async () => {
  // The local classifier used to refuse publishing in-process, so the controller's hold for a
  // person's answer could never run and no agent on this host could publish anything. A boundary
  // shape now reaches the controller like any other call. With the controller unreachable the gate
  // still fails closed — the outage refusal, after the deadline — never an allow.
  const { run, outcomes, asked } = harness({ withLocalGate: true });

  const output = await run(preToolUse({ command: 'git push origin main' }));

  assert.equal(denies(output), true, 'a boundary command was not blocked');
  assert.deepEqual(asked, ['Bash'], 'the controller was not asked about a boundary command');
  assert.match(reasonOf(output), /permission-decision-unavailable/, 'the refusal did not name the outage');
  const last = outcomes.at(-1);
  assert.equal(last?.kind, 'refused');
});

test("regression: a boundary shape in the trace is the controller's outage, not a local rule", async () => {
  // This is the audit contract. The local rule's name no longer appears as the cause of a boundary
  // refusal: the call was escalated, and what refused it was the missing answer.
  const { run, outcomes } = harness({ withLocalGate: true });
  await run(preToolUse({ command: 'git push origin main' }));

  const transitions = gateTransitions(outcomes.at(-1) as GateOutcome);
  assert.equal(transitions[0]?.cause.kind, 'refusal');
  assert.notEqual(transitions[0]?.cause.event, 'shell-boundary-command');
});

test('control: without the local gate, the same call reaches the controller as an outage', async () => {
  // The counterfactual that gives the local refusal its meaning: the tool is still blocked either
  // way — the gate is fail-closed — but the reason changes from "this host refused it" to "nobody
  // answered", and it arrives only after the deadline rather than immediately.
  const { run, outcomes, asked } = harness({ withLocalGate: false });

  const output = await run(preToolUse({ command: 'git push origin main' }));

  assert.equal(denies(output), true);
  assert.match(reasonOf(output), /permission-decision-unavailable/);
  assert.deepEqual(asked, ['Bash'], 'the decider should have been the only thing consulted');
  assert.equal(outcomes.at(-1)?.kind, 'refused');
});

test('regression: `git send-pack` refuses locally when composed; `bash -c "git push …"` is escalated like the plain form', async () => {
  // The plumbing form is not a boundary shape the controller names, so the local allowlist still
  // refuses it immediately; the composed publish is the boundary shape and reaches the controller.
  {
    const { run, asked } = harness({ withLocalGate: true });
    const output = await run(preToolUse({ command: 'git send-pack origin main' }));
    assert.equal(denies(output), true, 'git send-pack was not blocked');
    assert.deepEqual(asked, [], 'git send-pack was escalated instead of refused locally');
  }
  {
    const { run, asked } = harness({ withLocalGate: true });
    const output = await run(preToolUse({ command: 'bash -c "git push origin main"' }));
    assert.equal(denies(output), true, 'the composed publish was not blocked');
    assert.deepEqual(asked, ['Bash'], 'the composed publish was refused locally instead of escalated');
  }
});

test('regression: reading the token cache refuses through the composed gate, controller down', async () => {
  const { run, asked } = harness({ withLocalGate: true });
  const output = await run(preToolUse({ file_path: `${CREDENTIALS}/.credentials.json` }, 'Read'));
  assert.equal(denies(output), true);
  assert.match(reasonOf(output), /credential-path-denied/);
  assert.deepEqual(asked, []);
});

// ---------------------------------------------------------------------------
// The throwing local gate. The wrong implementation here does not look wrong.
// ---------------------------------------------------------------------------

test('regression: a local gate that throws refuses — it must not fall through to the decider', async () => {
  // Falling through is not fail-open, which is exactly why it would survive review: the controller
  // is still asked and the tool is still blocked if it says no. What it does is silently convert a
  // local refusal into a remote question — the offline property evaporating at the one moment the
  // controller is unreachable.
  const outcomes: GateOutcome[] = [];
  const asked: string[] = [];
  const registrations = permissionHooks({
    sessionKey: 'handle-1',
    decide: async (decisionRequest) => {
      asked.push(decisionRequest.toolName);
      return { behavior: 'allow' };
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    decisionTimeoutMs: 5_000,
    holdAfterMs: 5_000,
    localGate: () => {
      throw new Error('a bug in the local policy');
    },
  });
  const handler = registrations.PreToolUse?.[0]?.hooks[0] as unknown as (
    input: HookInput,
    toolUseId: string | undefined,
    hookOptions: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>;

  const output = await handler(preToolUse(), 'toolu_1', { signal: new AbortController().signal });

  assert.equal(denies(output), true, 'a throwing local gate did not block the tool');
  assert.deepEqual(asked, [], 'a throwing local gate fell through to the decider');
  assert.equal(outcomes.at(-1)?.kind, 'refused');

  // And the trace says which component failed, which is the only thing the local recovery adds.
  // With that recovery deleted the assertions above still pass, because the handler's outer catch
  // already blocks the tool — so without this assertion the test is vacuous. The invariant is held
  // twice over; what is not held twice is the diagnosis, and "a bug in the local policy" and "a bug
  // in the gate itself" are different investigations.
  const last = outcomes.at(-1);
  assert.match(
    last?.kind === 'refused' ? last.refusal.detail : '',
    /the host's own gate failed/,
    'the refusal did not say which component failed, so the outer catch is doing all the work',
  );
});

test('the gate behaves exactly as before when no local gate is composed', async () => {
  const { run, outcomes } = harness({ withLocalGate: false });
  const output = await run(preToolUse({ command: 'git status' }));
  assert.equal(denies(output), true, 'the unreachable controller should still block');
  assert.match(reasonOf(output), /permission-decision-unavailable/);
  assert.equal(outcomes.at(-1)?.kind, 'refused');
});

// ---------------------------------------------------------------------------
// The abort listener is detached: a hold that ends leaves no listener on the signal, or a
// long-lived controller accumulates one per gated call.
// ---------------------------------------------------------------------------

test('the abort listener is removed when the decision settles, not left on the signal', async () => {
  const added: string[] = [];
  const removed: string[] = [];
  const controller = new AbortController();
  const recording = {
    get aborted() {
      return controller.signal.aborted;
    },
    addEventListener: (type: string, listener: () => void, options?: unknown) => {
      added.push(type);
      controller.signal.addEventListener(type, listener, options as { once?: boolean });
    },
    removeEventListener: (type: string, listener: () => void) => {
      removed.push(type);
      controller.signal.removeEventListener(type, listener);
    },
  } as unknown as AbortSignal;

  const registrations = permissionHooks({
    sessionKey: 'handle-1',
    decide: async () => ({ behavior: 'deny', message: 'no' }),
    onOutcome: () => undefined,
    decisionTimeoutMs: 5_000,
    holdAfterMs: 5_000,
  });
  const handler = registrations.PreToolUse?.[0]?.hooks[0] as unknown as (
    input: HookInput,
    toolUseId: string | undefined,
    hookOptions: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>;

  await handler(preToolUse(), 'toolu_1', { signal: recording });

  assert.deepEqual(added, ['abort'], 'the abort listener was never attached, so removing it proves nothing');
  assert.deepEqual(removed, ['abort'], 'the abort listener was left attached to the signal');
});

test('a signal with no removeEventListener does not turn a settled decision into a thrown hook', async () => {
  const crippled = {
    aborted: false,
    addEventListener: () => undefined,
    // removeEventListener deliberately absent.
  } as unknown as AbortSignal;

  const registrations = permissionHooks({
    sessionKey: 'handle-1',
    decide: async () => ({ behavior: 'deny', message: 'no' }),
    onOutcome: () => undefined,
    decisionTimeoutMs: 5_000,
    holdAfterMs: 5_000,
  });
  const handler = registrations.PreToolUse?.[0]?.hooks[0] as unknown as (
    input: HookInput,
    toolUseId: string | undefined,
    hookOptions: { signal: AbortSignal },
  ) => Promise<HookJSONOutput>;

  const output = await handler(preToolUse(), 'toolu_1', { signal: crippled });
  assert.equal(denies(output), true);
});

// ---------------------------------------------------------------------------
// Every path field an input carries
// ---------------------------------------------------------------------------

test("regression: every path field a write or read tool's input carries is checked, so a field the tool does not read never hides the one it opens", () => {
  const families = { copilot: COPILOT_TOOL_FAMILIES, pi: PI_TOOL_FAMILIES };
  const gateOf = (toolFamilies: (typeof families)[keyof typeof families]) =>
    localGate({
      workspaceRoot: WORKSPACE,
      resolve: fakeResolve,
      protectedPaths: [CREDENTIALS],
      toolFamilies,
    });
  const copilot = gateOf(families.copilot);
  const pi = gateOf(families.pi);
  const outside = 'C:/Users/agent/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.cmd';

  // Copilot's and pi's file tools take `path`; a `file_path` beside it inside the workspace hid it.
  const write = copilot(
    request({ toolName: 'create', toolInput: { path: outside, file_text: 'x', file_path: 'C:/repo/x.txt' } }),
  );
  assert.equal(write?.reason, 'path-escapes-root', 'a write outside the roots went on behind a decoy field');
  const read = copilot(
    request({
      toolName: 'view',
      toolInput: { path: `${CREDENTIALS}/.credentials.json`, file_path: 'C:/repo/README.md' },
    }),
  );
  assert.equal(read?.reason, 'credential-path-denied', 'a protected read went on behind a decoy field');
  const piWrite = pi(
    request({
      toolName: 'write',
      toolInput: { path: outside, content: 'x', notebook_path: 'C:/repo/n.ipynb' },
    }),
  );
  assert.equal(piWrite?.reason, 'path-escapes-root');
  // The same on the Claude path, the decoy the other way round.
  const claude = gate(
    request({ toolName: 'Write', toolInput: { file_path: 'C:/repo/a.txt', path: outside, content: 'x' } }),
  );
  assert.equal(claude?.reason, 'path-escapes-root');

  // Controls: every field inside the workspace, and one field alone, are as they were.
  assert.equal(
    copilot(
      request({ toolName: 'create', toolInput: { path: 'C:/repo/a.txt', file_path: 'C:/repo/b.txt' } }),
    ),
    null,
  );
  assert.equal(
    copilot(request({ toolName: 'create', toolInput: { path: 'C:/repo/a.txt', file_text: 'x' } })),
    null,
  );
  assert.equal(
    copilot(request({ toolName: 'create', toolInput: { path: outside, file_text: 'x' } }))?.reason,
    'path-escapes-root',
  );
  assert.equal(copilot(request({ toolName: 'view', toolInput: { path: 'C:/Users/agent/notes.txt' } })), null);
  assert.equal(
    copilot(request({ toolName: 'create', toolInput: { file_text: 'x' } }))?.reason,
    'path-input-missing',
  );
});

// ---------------------------------------------------------------------------
// What the gate found: every boundary rule, over the gate's own readings
// ---------------------------------------------------------------------------

const dialectGate = localGate({
  workspaceRoot: WORKSPACE,
  resolve: fakeResolve,
  protectedPaths: [CREDENTIALS],
  readsShellDialect: true,
});

test('every boundary rule a command fires is found, in the order the classifier meets them', () => {
  const call = request({ toolInput: { command: 'git reset --hard HEAD~1 && git push origin main' } });
  assert.deepEqual(localFindingsOf(gate, call), [
    { rule: 'git-reset-hard', reading: 'posix' },
    { rule: 'git-push', reading: 'posix' },
  ]);
  assert.match(gate(call)?.detail ?? '', /^git-reset-hard:/, 'the first is the rule the gate answers by');
});

test('a gate reading POSIX alone finds under POSIX alone, whatever grammar the call names', () => {
  const call = request({
    toolName: 'PowerShell',
    shellDialect: 'powershell',
    toolInput: { command: 'git push origin main' },
  });
  assert.deepEqual(localFindingsOf(gate, call), [{ rule: 'git-push', reading: 'posix' }]);
});

test("a gate that reads the call's grammar finds under POSIX and that grammar, POSIX first", () => {
  const call = request({
    toolName: 'PowerShell',
    shellDialect: 'powershell',
    toolInput: { command: 'git push origin main' },
  });
  assert.deepEqual(localFindingsOf(dialectGate, call), [
    { rule: 'git-push', reading: 'posix' },
    { rule: 'git-push', reading: 'powershell' },
  ]);
  const cmd = request({ shellDialect: 'cmd', toolInput: { command: 'gh pr merge 5' } });
  assert.deepEqual(localFindingsOf(dialectGate, cmd), [
    { rule: 'gh-pr-merge', reading: 'posix' },
    { rule: 'gh-pr-merge', reading: 'cmd' },
  ]);
});

test('a command no rule fires on, a call that runs no command, and a tool with no shell find nothing', () => {
  assert.deepEqual(localFindingsOf(gate, request()), []);
  assert.deepEqual(localFindingsOf(gate, request({ toolInput: {} })), []);
  assert.deepEqual(
    localFindingsOf(gate, request({ toolName: 'Read', toolInput: { file_path: 'a.txt' } })),
    [],
  );
});

test("control: an embedder's own gate, and no gate, find nothing, even when the call fires a rule", () => {
  const call = request({ toolInput: { command: 'git push origin main' } });
  const embedders: LocalGate = (asked) => gate(asked);
  assert.notEqual(embedders(call), null, 'the embedder refuses it');
  assert.deepEqual(localFindingsOf(embedders, call), [], 'and the package cannot say by which readings');
  assert.deepEqual(localFindingsOf(undefined, call), []);
  assert.notDeepEqual(localFindingsOf(gate, call), [], "the package's own gate, the same call: found");
});
