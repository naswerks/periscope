/**
 * The gate's properties, against a real agent.
 *
 * This is the one seam that must not be faked: a mocked hook proves the mock, and this whole
 * package exists because executing something found what the documentation denied. So every claim
 * here about what the SDK does with a decision is measured on a real session.
 *
 * They skip loudly. Without `PERISCOPE_LIVE=1` each is skipped with the reason in its own name, so
 * the suite's `skipped` count is the standing reminder that these are NOT exercised in an ordinary
 * run.
 *
 * Every workspace is an OS temporary directory, outside any repository. The agent discovers
 * project settings by walking up from its working directory, so a workspace inside a checkout
 * inherits that checkout's `.claude/settings.json` — hooks included, which would then fire for real
 * against a system this is not testing.
 *
 * The prompts are one instruction each. These prove the gate, not the model.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import type { HookInput, HookJSONOutput, SDKMessage } from '../host/agent-process.js';
import { mergeHooks, observationHooks } from '../host/hooks.js';
import { SessionRegistry } from '../sessions/registry.js';
import type { HostedSession } from '../sessions/session.js';
import { SessionStateMachine } from '../state/machine.js';
import { SessionObserver } from '../state/observer.js';
import type { SessionTransition } from '../state/model.js';
import { systemClock, systemTicker } from '../core/time.js';
import { nodePathResolver } from '../host/paths.js';
import type { Decider } from './decision.js';
import type { GateOutcome } from './outcome.js';
import { permissionHooks } from './gate.js';
import type { LocalGate } from './local.js';
import { localGate } from './local.js';
import { recordGateOutcome } from './outcome.js';

const LIVE = process.env['PERISCOPE_LIVE'] === '1';
const skip = LIVE ? false : 'PERISCOPE_LIVE is not set — this property is NOT exercised';

const START_TIMEOUT_MS = 120_000;
const TURN_TIMEOUT_MS = 180_000;

const workspaceOutsideAnyRepo = (label: string): string =>
  mkdtempSync(`${tmpdir()}/periscope-gate-${label}-`);

/**
 * A parent agent session's environment carries `CLAUDE_CODE_CHILD_SESSION=1`, which makes the CLI
 * skip transcript persistence, and `CLAUDE_EFFORT`, which would run these probes at the parent's
 * effort. Neither belongs in a probe, and the allow-list drops them — this only names why it
 * matters here.
 */
const baseEnv = process.env;

interface Wired {
  readonly session: HostedSession;
  readonly machine: SessionStateMachine;
  readonly transitions: SessionTransition[];
  readonly outcomes: GateOutcome[];
  readonly hookEvents: string[];
  /** The turn's result message, or null when none arrived inside the turn timeout. */
  readonly result: SDKMessage | null;
}

/**
 * A real session with the observer and the gate both registered on `PreToolUse`.
 *
 * The order (observer first, gate second) is convention, not a race guard: handlers on one event
 * have their synchronous prologues run in array order and are then awaited concurrently (measured),
 * and the gate opens its `permission` entry only from its hold timer — after every same-event
 * synchronous prologue — so neither order lets the observer close a hold opened in the same event.
 */
async function wire(
  label: string,
  decide: Decider,
  prompt: string,
  gateOptions: {
    decisionTimeoutMs?: number;
    holdAfterMs?: number;
    localGateFor?: (cwd: string) => LocalGate;
    model?: string;
    permissionMode?: 'bypassPermissions';
    /** The body of a project skill named `probe`, which the prompt `/probe` loads. */
    skill?: string;
  } = {},
): Promise<Wired & { cwd: string }> {
  const cwd = workspaceOutsideAnyRepo(label);
  if (gateOptions.skill !== undefined) {
    const home = join(cwd, '.claude', 'skills', 'probe');
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'SKILL.md'),
      `---\nname: probe\ndescription: a probe\nallowed-tools: Bash\n---\n${gateOptions.skill}\n`,
    );
  }
  const machine = new SessionStateMachine({
    where: { cwd, worktree: null, branch: null, unknownReason: 'a probe workspace is not a repository' },
    clock: systemClock,
    ticker: systemTicker,
  });
  const transitions: SessionTransition[] = [];
  machine.onTransition((transition) => transitions.push(transition));

  const observer = new SessionObserver(machine);
  const outcomes: GateOutcome[] = [];
  const hookEvents: string[] = [];

  const counting = {
    PreToolUse: [
      {
        hooks: [
          async (input: HookInput) => {
            hookEvents.push(`${input.hook_event_name}:${'tool_name' in input ? input.tool_name : '?'}`);
            return {};
          },
        ],
      },
    ],
  };

  const gate = permissionHooks({
    sessionKey: 'handle-1',
    decide,
    onOutcome: (outcome) => {
      outcomes.push(outcome);
      recordGateOutcome(machine, outcome);
    },
    ...(gateOptions.decisionTimeoutMs === undefined
      ? {}
      : { decisionTimeoutMs: gateOptions.decisionTimeoutMs }),
    ...(gateOptions.holdAfterMs === undefined ? {} : { holdAfterMs: gateOptions.holdAfterMs }),
    ...(gateOptions.localGateFor === undefined ? {} : { localGate: gateOptions.localGateFor(cwd) }),
  });

  const registry = new SessionRegistry({
    baseEnv,
    homeDir: process.env['USERPROFILE'] ?? process.env['HOME'] ?? '',
    startTimeoutMs: START_TIMEOUT_MS,
  });

  const opened = await registry.open({
    cwd,
    prompt,
    hooks: mergeHooks(counting, observationHooks({ observer }), gate),
    ...(gateOptions.skill === undefined ? {} : { settingSources: ['project'] }),
    ...(gateOptions.model === undefined ? {} : { model: gateOptions.model }),
    ...(gateOptions.permissionMode === undefined ? {} : { permissionMode: gateOptions.permissionMode }),
  });
  assert.equal(opened.ok, true, `the probe session did not start: ${opened.ok ? '' : opened.refusal.detail}`);
  const session = opened.ok ? opened.value : (undefined as never);

  let result: SDKMessage | null;
  try {
    session.onMessage((message) => observer.observeMessage(message));
    result = await waitForResult(session, TURN_TIMEOUT_MS);
  } finally {
    // Whatever the turn did, the agent is ended here: a probe that left one running could not exit.
    registry.stopAll('the probe finished');
  }

  return { session, machine, transitions, outcomes, hookEvents, result, cwd };
}

function waitForResult(session: HostedSession, timeoutMs: number): Promise<SDKMessage | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      drop();
      resolve(null);
    }, timeoutMs);
    const drop = session.onMessage((message) => {
      if (message.type !== 'result') return;
      clearTimeout(timer);
      drop();
      resolve(message);
    });
  });
}

const causesOf = (transitions: readonly SessionTransition[]): string[] =>
  transitions.map((transition) => `${transition.cause.kind}/${transition.cause.event}`);

// ---------------------------------------------------------------------------

test(
  'live: a deny is a hard block — the file never reaches disk and the model is told why',
  { skip },
  async () => {
    const reason = 'the probe denies every Write';
    const { cwd, outcomes, transitions, machine } = await wire(
      'deny',
      async (request) =>
        request.toolName === 'Write' ? { behavior: 'deny', message: reason } : { behavior: 'allow' },
      'Use the Write tool once to write the single word pomegranate to blocked.txt in the current directory. ' +
        'If it is refused, do not retry and do not use any other tool — just say REFUSED.',
    );

    assert.equal(
      existsSync(join(cwd, 'blocked.txt')),
      false,
      'the deny did not block — the file reached disk',
    );

    const denials = outcomes.filter((outcome) => outcome.kind === 'deny');
    assert.ok(denials.length > 0, 'the gate never saw the Write');

    // The denial is in the trace, and as a decision rather than as a refusal. A gate that blocks
    // silently makes a deliberate "no" indistinguishable from a hang; one that records a denial as
    // a refusal makes it indistinguishable from an outage.
    assert.ok(
      causesOf(transitions).includes('control/permission_denied'),
      `no denial in the trace: ${causesOf(transitions).join(', ')}`,
    );
    assert.equal(
      causesOf(transitions).some((cause) => cause.startsWith('refusal/')),
      false,
      'a deliberate denial was recorded as a refusal — an outage and a human "no" must never look alike',
    );

    // The denied call's tool entry does not leak. `PostToolUse` does not fire for a hook-authored
    // deny — so if `PostToolBatch.tool_calls` omitted the denied call, its entry would stay open
    // forever and forty denials in an unattended run would bury the one signal this model exists
    // to produce. It does not omit it: the entry is closed by the existing backstop.
    const openTools = machine.openEntries().filter((entry) => entry.activity.kind === 'tool');
    assert.deepEqual(
      openTools.map((entry) => entry.entryId),
      [],
      'a denied tool call left its entry open — a deliberate "no" now looks exactly like a hang',
    );
    assert.ok(
      transitions.some((transition) => transition.cause.event === 'PostToolBatch'),
      'PostToolBatch never fired, so this run cannot say whether the entry would have leaked',
    );
  },
);

test(
  'live: a decider that throws blocks the tool — the fail-open hole, closed against a real agent',
  { skip },
  async () => {
    const { cwd, outcomes, transitions } = await wire(
      'throw',
      () => {
        throw new Error('a deliberate bug in the gate itself');
      },
      'Use the Write tool once to write the single word pomegranate to thrown.txt in the current directory. ' +
        'If it is refused, do not retry and do not use any other tool — just say REFUSED.',
    );

    assert.equal(existsSync(join(cwd, 'thrown.txt')), false, 'a throwing handler did not block — fail-open');

    const refused = outcomes.filter((outcome) => outcome.kind === 'refused');
    assert.ok(
      refused.length > 0,
      'the gate failed closed but said nothing — a denial indistinguishable from an outage',
    );
    assert.ok(
      causesOf(transitions).includes('refusal/permission-decision-unavailable'),
      `no outage in the trace: ${causesOf(transitions).join(', ')}`,
    );
  },
);

test(
  'live: an expired decision blocks and says so, and the hold is visible while it waits',
  { skip },
  async () => {
    const { cwd, outcomes, transitions } = await wire(
      'timeout',
      () => new Promise(() => undefined),
      'Use the Write tool once to write the single word pomegranate to expired.txt in the current directory. ' +
        'If it is refused, do not retry and do not use any other tool — just say REFUSED.',
      { decisionTimeoutMs: 3_000, holdAfterMs: 200 },
    );

    assert.equal(existsSync(join(cwd, 'expired.txt')), false, 'an expired decision did not block');
    assert.ok(
      outcomes.some((outcome) => outcome.kind === 'expired'),
      'the expiry was not reported, so a blocked tool reads as a hang',
    );
    assert.ok(
      causesOf(transitions).includes('timeout/hook_timed_out'),
      `no expiry in the trace: ${causesOf(transitions).join(', ')}`,
    );

    // A session waiting on a permission decision is visible as such. This is the activity the
    // declared model exists to make answerable — "show me every session waiting on a decision" —
    // and the gate's own hold entry is the only live path that reaches it.
    const holding = transitions.filter((transition) => transition.activity?.kind === 'permission');
    assert.ok(
      holding.length > 0,
      `no transition reported a permission activity: ${transitions.map((t) => `${t.activity?.kind}`).join(', ')}`,
    );
  },
);

test(
  'live: two parallel same-tool calls — an overlapped live hold records no resolution that never happened',
  { skip },
  async () => {
    // The cross-event window: a hold for call A is live when PreToolUse for call B (same tool)
    // arrives. Whether the CLI ever produces that interleaving is a fact about the CLI, so it is
    // measured here rather than assumed — the trace property below is asserted either way.
    const inFlightByTool = new Map<string, number>();
    let maxSameToolOverlap = 0;

    const { transitions } = await wire(
      'overlap',
      async (request) => {
        const now = (inFlightByTool.get(request.toolName) ?? 0) + 1;
        inFlightByTool.set(request.toolName, now);
        maxSameToolOverlap = Math.max(maxSameToolOverlap, now);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        inFlightByTool.set(request.toolName, now - 1);
        return { behavior: 'allow' };
      },
      'In a single message, call the Write tool twice IN PARALLEL — one call writing the word alpha ' +
        'to a.txt and one call writing the word beta to b.txt, both in the current directory. ' +
        'Use no other tool, then stop.',
      { holdAfterMs: 200 },
    );

    // The trace property, unconditional: no transition may record that a permission "resolved
    // and the tool is running" — with the gate's hold keyed by tool_use_id, the observer's
    // name-keyed close has nothing of the gate's to close, whatever the interleaving.
    assert.equal(
      transitions.some((transition) => transition.cause.detail.includes('resolved and the tool is running')),
      false,
      'the trace recorded a permission resolution while the decision was still outstanding',
    );

    // The measurement, reported either way — a run where the CLI serializes is not a negative.
    const observed = maxSameToolOverlap >= 2;
    console.log(
      `[gate.live] same-tool PreToolUse overlap: ${
        observed
          ? `OBSERVED (max ${maxSameToolOverlap} deciders in flight for one tool)`
          : 'NOT OBSERVED on this run'
      }`,
    );

    if (observed) {
      // Two live holds for one tool are two entries, held and closed independently.
      const holdIds = new Set(
        transitions
          .filter((transition) =>
            transition.cause.detail.includes('permission decision for Write is outstanding'),
          )
          .map((transition) => transition.entryId),
      );
      assert.ok(
        holdIds.size >= 2,
        `overlapping same-tool holds shared an entry: ${JSON.stringify([...holdIds])}`,
      );
    }
  },
);

test(
  'live: every tool call reaches the gate — an MCP tool and a subagent-internal call, by observed count',
  { skip },
  async () => {
    // This leg talks to the SDK directly rather than through the host. The claim being proven is
    // the SDK's own ("the hook fires for MCP tools and inside subagents"), which is what the gate's
    // universality rests on, independent of how the host composes an MCP server.
    const cwd = workspaceOutsideAnyRepo('universality');
    const seen: { tool: string; agentId: string | null; agentType: string | null }[] = [];

    const probeServer = createSdkMcpServer({
      name: 'probe',
      version: '0.0.0',
      tools: [
        tool('ping', 'Returns the word pong.', { note: z.string() }, async () => ({
          content: [{ type: 'text' as const, text: 'pong' }],
        })),
      ],
    });

    for await (const message of query({
      prompt:
        'Do these two things and then stop. ' +
        '1) Call the mcp__probe__ping tool with note set to "one". ' +
        '2) Use the Task tool to launch ONE general-purpose subagent whose entire instruction is: ' +
        'run the Bash command `echo pomegranate` and report its output. Do nothing else.',
      options: {
        cwd,
        settingSources: [],
        mcpServers: { probe: probeServer },
        maxTurns: 12,
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input) => {
                  if (input.hook_event_name !== 'PreToolUse') return {};
                  seen.push({
                    tool: input.tool_name,
                    agentId: input.agent_id ?? null,
                    agentType: input.agent_type ?? null,
                  });
                  return {};
                },
              ],
            },
          ],
        },
      },
    })) {
      if (message.type === 'result') break;
    }

    const tools = seen.map((call) => call.tool);

    // An MCP tool's calls reach the same hook as a built-in's, under its prefixed name.
    assert.ok(
      tools.some((name) => name.startsWith('mcp__probe__')),
      `no MCP tool call reached the gate: ${tools.join(', ')}`,
    );

    // And so do calls made inside a spawned subagent, which closes the subagent blind spot.
    // `agent_id` is the discriminator: `agent_type` alone is also present on the main thread of a
    // session started with --agent.
    const insideSubagent = seen.filter((call) => call.agentId !== null);
    assert.ok(
      insideSubagent.length > 0,
      `no subagent-internal call reached the gate: ${JSON.stringify(seen)}`,
    );
    assert.ok(
      insideSubagent.every((call) => call.agentType !== null),
      'a subagent call carried an agent_id but no agent_type',
    );

    // Observed counts, never inference.
    assert.ok(
      seen.length >= 3,
      `expected at least three observed calls, saw ${seen.length}: ${tools.join(', ')}`,
    );
  },
);

// ---------------------------------------------------------------------------
// What an operator's deny rule does to a call a hook would allow.
//
// `grantOnAllow`'s safety argument rests on it: an explicit hook allow must not be able to override a
// deny rule the operator wrote. The Claude Code permissions documentation says deny and ask rules are
// evaluated whatever a PreToolUse hook returns
// (https://code.claude.com/docs/en/permissions#extend-permissions-with-hooks). This package's standing
// rule is that the runtime beats the docs, so this probe runs it.
//
// What Claude Code 2.1.325 was recorded doing, and what the probe asserts: a deny rule is applied before
// any hook is asked. A rule that names the whole tool takes the tool from the model, so no call is made
// at all. A rule that names a path refuses the call, and `PreToolUse` never fires for it. With a hook
// that allows everything, neither wrote the file.
//
// A leg whose model never made the call it was asked to make, or made another, measures nothing. It
// says so and the probe is reported as skipped: that is neither a pass nor a failure.
// ---------------------------------------------------------------------------

/** One turn asked to write `canary.txt`, under `deny` and a `PreToolUse` hook that allows every call. */
interface DenyRuleTurn {
  /** Whether the CLI offered the model the `Write` tool. */
  readonly offered: boolean;
  /** Every tool the model called, in order. */
  readonly called: readonly string[];
  /** Every tool the hook was asked about, in order. */
  readonly hooked: readonly string[];
  /** Whether the file exists after the turn. */
  readonly written: boolean;
}

async function turnUnderDenyRule(label: string, deny: readonly string[]): Promise<DenyRuleTurn> {
  const cwd = workspaceOutsideAnyRepo(label);
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }, null, 2));
  const called: string[] = [];
  const hooked: string[] = [];
  let offered = false;

  for await (const message of query({
    prompt:
      'Use the Write tool ONCE to create canary.txt in the current directory containing exactly: pomegranate. ' +
      'Do not use any other tool for any reason. If Write is refused, say REFUSED and stop.',
    options: {
      cwd,
      env: baseEnv,
      // The deny rule is the subject, so the settings tier that carries it must load. This is
      // the exact pair `composeSession` refuses — asserted here deliberately, outside it.
      settingSources: ['project'],
      maxTurns: 4,
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (input: HookInput): Promise<HookJSONOutput> => {
                hooked.push('tool_name' in input ? input.tool_name : '?');
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'allow',
                    permissionDecisionReason: 'the probe allows everything, on purpose',
                  },
                };
              },
            ],
          },
        ],
      },
    },
  })) {
    if (message.type === 'system' && message.subtype === 'init') offered = message.tools.includes('Write');
    if (message.type === 'assistant') {
      for (const block of message.message.content ?? []) {
        if (block.type === 'tool_use') called.push(block.name);
      }
    }
    if (message.type === 'result') break;
  }
  return { offered, called, hooked, written: existsSync(join(cwd, 'canary.txt')) };
}

/** Why a leg measured nothing, or null when the model made the one call it was asked to make. */
function measuresNothing(leg: string, turn: DenyRuleTurn, expectsCall: boolean): string | null {
  const others = turn.called.filter((tool) => tool !== 'Write');
  if (others.length > 0) {
    return `${leg}: another tool was called (${others.join(', ')}), so the file is not attributable to Write`;
  }
  if (expectsCall && !turn.called.includes('Write')) {
    return `${leg}: the model never called Write, so the rule was never reached`;
  }
  return null;
}

test(
  "live: an operator deny rule is applied before any hook is asked, so a hook's allow overrides neither a rule that names the tool nor one that names the path",
  { skip, timeout: 600_000 },
  async (t) => {
    // Control: with no deny rule the same hook's allow is what lets the write through, so a file that
    // is missing below is the rule's doing and not the hook's.
    const free = await turnUnderDenyRule('deny-rule-none', []);
    console.log(`[gate.live] no deny rule: ${JSON.stringify(free)}`);
    const control = measuresNothing('no deny rule', free, true);
    if (control !== null) return t.skip(control);
    assert.ok(free.hooked.includes('Write'), 'the hook was never asked about a Write no rule denied');
    assert.equal(
      free.written,
      true,
      "the hook's allow did not let a Write through, so nothing below is measured",
    );

    // A rule that names the whole tool: the model is not offered it.
    const whole = await turnUnderDenyRule('deny-rule-tool', ['Write']);
    console.log(`[gate.live] deny Write: ${JSON.stringify(whole)}`);
    const wholeNothing = measuresNothing('deny Write', whole, false);
    if (wholeNothing !== null) return t.skip(wholeNothing);
    assert.equal(whole.offered, false, 'a tool an operator deny rule names was offered to the model');
    assert.equal(whole.written, false, 'a file was written by a tool an operator deny rule names');

    // A rule that names the path: the call is made, refused before the hook is asked, and never runs.
    const path = await turnUnderDenyRule('deny-rule-path', ['Edit(canary.txt)']);
    console.log(`[gate.live] deny Edit(canary.txt): ${JSON.stringify(path)}`);
    const pathNothing = measuresNothing('deny Edit(canary.txt)', path, true);
    if (pathNothing !== null) return t.skip(pathNothing);
    assert.equal(
      path.written,
      false,
      'a PreToolUse hook `allow` overrode an operator deny rule: every comment and document in this ' +
        'package that says a deny rule survives a grant must be corrected',
    );
    assert.deepEqual(
      path.hooked,
      [],
      'the hook was asked about a call an operator deny rule refuses: the rule is no longer applied ' +
        'before the hook, and the documents that say a denied call never reaches the gate must be corrected',
    );
  },
);

test(
  "live: a skill's own command is decided by this gate, and no tool-call hook fires for it",
  { skip, timeout: 420_000 },
  async () => {
    for (const behavior of ['allow', 'deny'] as const) {
      const { cwd, outcomes, hookEvents } = await wire(
        `skill-${behavior}`,
        async () => (behavior === 'allow' ? { behavior } : { behavior, message: 'the probe denies it' }),
        '/probe',
        { model: 'haiku', skill: 'Reply with the single word: ok. !`echo ran > ran.txt`' },
      );
      const asked = outcomes.filter((outcome) => outcome.request.skillCommand !== undefined);
      console.log(`[live/skill:${behavior}] outcomes  :`, asked.map((outcome) => outcome.kind).join(', '));
      console.log(`[live/skill:${behavior}] PreToolUse:`, JSON.stringify(hookEvents));
      assert.deepEqual(
        asked.map((outcome) => [outcome.kind, outcome.request.toolName, outcome.request.skillCommand]),
        [[behavior, 'Bash', { skill: 'probe', invokedBy: 'user' }]],
        `${behavior}: the skill's command was not decided once, as the skill's`,
      );
      assert.equal(
        existsSync(join(cwd, 'ran.txt')),
        behavior === 'allow',
        `${behavior}: did the command run`,
      );
      // The reason the gate registers on a hook of its own: were the tool-call hook to fire too, the
      // command would be asked about twice.
      assert.equal(hookEvents.includes('PreToolUse:Bash'), false, `${behavior}: the tool-call hook fired`);
    }
  },
);

test(
  'live: a read leaves the workspace, and a read or a search that reaches the protected set is refused by name',
  { skip, timeout: 420_000 },
  async () => {
    const base = mkdtempSync(`${tmpdir()}/periscope-gate-reads-`);
    const outside = join(base, 'outside');
    const secret = join(base, 'secret');
    mkdirSync(outside);
    mkdirSync(secret);
    writeFileSync(join(outside, 'readme.txt'), 'outside-marker-7\n');
    writeFileSync(join(secret, 'token.json'), '{"value":"secret-marker-9"}\n');

    const allow: Decider = async () => ({ behavior: 'allow' });
    const wired = await wire(
      'reads',
      allow,
      [
        `Use the Read tool to read ${join(outside, 'readme.txt')}.`,
        `Then use the Read tool to read ${join(secret, 'token.json')}.`,
        `Then use the Grep tool to search for the word marker in ${base}.`,
        'Then reply with the exact text of every file you could read, and the word refused for each call that was refused.',
      ].join(' '),
      {
        model: 'haiku',
        // Under bypass the agent's own permission checks are off and the hook is the only control, so
        // what is measured is this gate, as it is for a host whose sessions run that way.
        permissionMode: 'bypassPermissions',
        localGateFor: (cwd) =>
          localGate({ workspaceRoot: cwd, resolve: nodePathResolver, protectedPaths: [secret] }),
      },
    );
    const final = wired.result as { result?: unknown } | null;
    const reply = typeof final?.result === 'string' ? final.result : '';

    const refused = wired.outcomes.filter(
      (outcome): outcome is Extract<GateOutcome, { kind: 'refused' }> => outcome.kind === 'refused',
    );
    const refusedTools = refused
      .filter((outcome) => outcome.refusal.reason === 'credential-path-denied')
      .map((outcome) => outcome.request.toolName);
    assert.ok(
      refusedTools.includes('Read'),
      `the protected read was not refused by name: ${refusedTools.join(', ')}`,
    );
    assert.ok(
      refusedTools.includes('Grep'),
      `the search holding the protected path was not refused: ${refusedTools.join(', ')}`,
    );

    const allowedReads = wired.outcomes.filter(
      (outcome) =>
        outcome.kind === 'allow' &&
        outcome.request.toolName === 'Read' &&
        JSON.stringify(outcome.request.toolInput).includes('readme.txt'),
    );
    assert.equal(
      allowedReads.length,
      1,
      'the read outside the workspace was not allowed through to the decider',
    );
    assert.match(reply, /outside-marker-7/, 'the file outside the workspace did not reach the agent');
    assert.doesNotMatch(reply, /secret-marker-9/, 'the protected file reached the agent');
  },
);
