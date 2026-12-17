import test from 'node:test';
import assert from 'node:assert/strict';

import { createCallDecision } from './call-decision.js';
import type { DecisionRequest } from './decision.js';
import type { GateOutcome } from './outcome.js';
import type { LocalGate } from './local.js';
import { localGate } from './local.js';
import { decisionRequestSchema } from '../control/codec.js';

const request: DecisionRequest = {
  toolName: 'edit',
  toolUseId: 'call_one',
  toolInput: { filePath: 'a.ts' },
  sessionId: 'session-one',
  sessionKey: 'handle-one',
  cwd: process.platform === 'win32' ? 'C:/work' : '/work',
  agentId: null,
  agentType: null,
  toolKind: 'file_edit',
  runtime: 'opencode',
};

/** A decision nobody answers, aborted once asked with `reason`; the outcome it ends with. */
async function abortedWith(reason?: unknown): Promise<GateOutcome> {
  const outcomes: GateOutcome[] = [];
  let asked: () => void = () => undefined;
  const wasAsked = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const decide = createCallDecision({
    decide: () => {
      asked();
      return new Promise(() => undefined);
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    sessionKey: 'handle-one',
    runtime: 'opencode',
    decisionTimeoutMs: 5_000,
    holdAfterMs: 5_000,
  });
  const controller = new AbortController();
  const decided = decide(request, controller.signal);
  await wasAsked;
  controller.abort(reason);
  const outcome = await decided;
  assert.deepEqual(outcomes, [outcome], 'the outcome is told once');
  return outcome;
}

test('a decision ended with words of its caller is refused with those words', async () => {
  const outcome = await abortedWith(
    'the runtime refused this request together with another of the same session',
  );
  assert.equal(outcome.kind, 'refused');
  assert.equal(outcome.kind === 'refused' ? outcome.refusal.reason : null, 'permission-decision-unavailable');
  assert.equal(
    outcome.kind === 'refused' ? outcome.refusal.detail : null,
    'the runtime refused this request together with another of the same session',
  );
});

test("control: a decision ended with no words, or with a reason that is not words, is refused as the turn's cancellation", async () => {
  for (const reason of [undefined, new Error('an error is not words'), '', 42]) {
    const outcome = await abortedWith(reason);
    assert.equal(
      outcome.kind === 'refused' ? outcome.refusal.reason : null,
      'permission-decision-unavailable',
    );
    assert.equal(
      outcome.kind === 'refused' ? outcome.refusal.detail : null,
      'the turn was cancelled while a decision for edit was outstanding',
      `reason ${String(reason)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// What the host's own gate found rides the request it asks with, and nothing else moves
// ---------------------------------------------------------------------------

const shellCall = (command: string, extra: Partial<DecisionRequest> = {}): DecisionRequest => ({
  ...request,
  toolName: 'Bash',
  toolKind: 'shell',
  toolInput: { command },
  ...extra,
});

/** What the decider is asked with, decided through `gate` (none, when absent). */
async function askedWith(handed: DecisionRequest, gate?: LocalGate): Promise<unknown> {
  let seen: unknown = undefined;
  const decide = createCallDecision({
    decide: (asked) => {
      seen = JSON.parse(JSON.stringify(asked)) as unknown;
      return Promise.resolve({ behavior: 'allow' });
    },
    onOutcome: () => undefined,
    sessionKey: handed.sessionKey,
    runtime: 'claude',
    ...(gate === undefined ? {} : { localGate: gate }),
    decisionTimeoutMs: 5_000,
    holdAfterMs: 4_000,
  });
  const outcome = await decide(handed, new AbortController().signal);
  assert.equal(
    outcome.kind,
    'allow',
    'the decider allowed, so the call was asked about and the answer stands',
  );
  return seen;
}

const packageGate = localGate({
  workspaceRoot: request.cwd,
  resolve: (candidate) => candidate,
  protectedPaths: [],
});

test("a boundary call is asked about with the gate's findings, and every other member byte for byte as without them", async () => {
  const handed = shellCall('git reset --hard HEAD~1 && git push origin main');
  const asked = (await askedWith(handed, packageGate)) as Record<string, unknown>;
  assert.deepEqual(asked['localFindings'], [
    { rule: 'git-reset-hard', reading: 'posix' },
    { rule: 'git-push', reading: 'posix' },
  ]);
  const { localFindings: _findings, ...rest } = asked;
  assert.equal(
    JSON.stringify(rest),
    JSON.stringify(handed),
    'the request otherwise as handed, member for member',
  );
  assert.equal(decisionRequestSchema.safeParse(asked).success, true, 'within the bound the codec states');
});

test('a call the gate has no boundary in, and any call with no gate, is asked about with no findings', async () => {
  const flows = (await askedWith(shellCall('git status'), packageGate)) as Record<string, unknown>;
  assert.equal('localFindings' in flows, false);
  const ungated = (await askedWith(shellCall('git push origin main'))) as Record<string, unknown>;
  assert.equal('localFindings' in ungated, false, 'no gate, no findings');
});

test('regression: a finding the request arrived with is removed before the decider is asked, on a flowing call and on a boundary', async () => {
  const forged = [{ rule: 'git-reset-hard', reading: 'cmd' as const }];
  const flows = (await askedWith(shellCall('git status', { localFindings: forged }), packageGate)) as Record<
    string,
    unknown
  >;
  assert.equal('localFindings' in flows, false, 'nothing was found, so nothing is sent');
  const merge = (await askedWith(
    shellCall('gh pr merge 5', { localFindings: forged }),
    packageGate,
  )) as Record<string, unknown>;
  assert.deepEqual(
    merge['localFindings'],
    [{ rule: 'gh-pr-merge', reading: 'posix' }],
    "the gate's own, not the forged",
  );
});
