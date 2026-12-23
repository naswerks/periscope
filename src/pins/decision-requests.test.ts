/**
 * Pin: `contracts/decision-requests/` holds decision requests as this build asks with them, and requests
 * past the bounds `decisionRequest` states in the published wire schema.
 *
 * A decision request rides HTTP, not the link, so these sit apart from the wire vectors. The requests a
 * decider is asked with are recorded, never typed: each call is decided through `createCallDecision` with
 * the package's own local gate, and the request the decider receives is what is written. The ones past a
 * bound are written by hand from a recorded one, one member changed, and the schema must refuse them. Every
 * one is checked against the codec's `decisionRequestSchema` and, by a validator that is not zod, against
 * the published schema.
 *
 * Accepting a change is `npm run contracts:update`, which sets `PERISCOPE_UPDATE_CONTRACTS=1` and makes
 * this file rewrite the requests before it checks them.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { decisionRequestSchema } from '../control/codec.js';
import { renderWireSchema } from '../control/wire-schema.js';
import { PROTOCOL_VERSION } from '../control/frames.js';
import { createCallDecision } from '../gate/call-decision.js';
import type { DecisionRequest } from '../gate/decision.js';
import { MAX_LOCAL_FINDINGS } from '../gate/decision.js';
import type { LocalGateOptions } from '../gate/local.js';
import { localGate } from '../gate/local.js';

const at = (relative: string): string => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

const DIRECTORY = at('contracts/decision-requests');
const UPDATE = process.env['PERISCOPE_UPDATE_CONTRACTS'] === '1';

interface Written {
  readonly name: string;
  readonly protocolVersion: number;
  readonly request: unknown;
  readonly expect: { readonly valid: boolean };
}

const WORKSPACE = '/work/repo';
const GATE: LocalGateOptions = {
  workspaceRoot: WORKSPACE,
  resolve: (candidate) => (candidate.startsWith('/') ? candidate : `${WORKSPACE}/${candidate}`),
  protectedPaths: ['/home/agent/.claude'],
};

const call = (overrides: Partial<DecisionRequest>): DecisionRequest => ({
  toolName: 'Bash',
  toolKind: 'shell',
  shellDialect: 'posix',
  runtime: 'claude',
  toolUseId: 'toolu_1',
  toolInput: { command: 'git status' },
  sessionId: 'agent-session-1',
  sessionKey: 'session-1',
  cwd: WORKSPACE,
  agentId: null,
  agentType: null,
  ...overrides,
});

/** The request the decider is asked with, when the call is decided through the package's own gate. */
async function asked(request: DecisionRequest, options: Partial<LocalGateOptions> = {}): Promise<unknown> {
  let seen: unknown = null;
  const decide = createCallDecision({
    decide: (one) => {
      seen = JSON.parse(JSON.stringify(one)) as unknown;
      return Promise.resolve({ behavior: 'allow' });
    },
    onOutcome: () => undefined,
    sessionKey: request.sessionKey,
    runtime: 'claude',
    localGate: localGate({ ...GATE, ...options }),
    decisionTimeoutMs: 5_000,
    holdAfterMs: 4_000,
  });
  await decide(request, new AbortController().signal);
  assert.notEqual(seen, null, `the decider was asked: ${JSON.stringify(request.toolInput)}`);
  return seen;
}

async function authored(): Promise<Written[]> {
  const without = await asked(call({}));
  const withFindings = await asked(
    call({ toolInput: { command: 'git reset --hard HEAD~1 && git push origin main' } }),
  );
  const twoReadings = await asked(
    call({
      toolName: 'PowerShell',
      shellDialect: 'powershell',
      toolInput: { command: 'git push origin main' },
    }),
    { readsShellDialect: true },
  );
  const forged = await asked(call({ localFindings: [{ rule: 'git-push', reading: 'posix' }] }));
  const skillCommand = await asked(
    call({
      toolUseId: 'skill-command-1',
      toolInput: { command: 'git push origin main' },
      skillCommand: { skill: 'release', invokedBy: 'claude' },
    }),
  );
  const outsideSandbox = await asked(
    call({ runtime: 'codex', toolUseId: 'approval-2', outsideSandbox: true }),
  );
  const base = withFindings as Record<string, unknown>;
  const finding = { rule: 'git-push', reading: 'posix' };
  return [
    { name: 'without-findings', request: without, valid: true },
    { name: 'with-findings', request: withFindings, valid: true },
    { name: 'with-findings-two-readings', request: twoReadings, valid: true },
    { name: 'forged-findings-removed', request: forged, valid: true },
    { name: 'skill-command', request: skillCommand, valid: true },
    { name: 'outside-sandbox', request: outsideSandbox, valid: true },
    {
      name: 'refused.too-many-findings',
      request: { ...base, localFindings: Array.from({ length: MAX_LOCAL_FINDINGS + 1 }, () => finding) },
      valid: false,
    },
    {
      name: 'refused.reading-outside-the-three',
      request: { ...base, localFindings: [{ rule: 'git-push', reading: 'zsh' }] },
      valid: false,
    },
    {
      name: 'refused.empty-rule',
      request: { ...base, localFindings: [{ rule: '', reading: 'posix' }] },
      valid: false,
    },
    {
      name: 'refused.skill-command-with-no-skill',
      request: { ...(skillCommand as object), skillCommand: { skill: '', invokedBy: 'claude' } },
      valid: false,
    },
    {
      name: 'refused.outside-sandbox-as-a-word',
      request: { ...(outsideSandbox as object), outsideSandbox: 'yes' },
      valid: false,
    },
  ].map(({ name, request, valid }) => ({
    name,
    protocolVersion: PROTOCOL_VERSION,
    request,
    expect: { valid },
  }));
}

const text = (one: Written): string => `${JSON.stringify(one, null, 2)}\n`;

test('the decision requests on disk are the ones this build asks with, and the ones past a bound', async () => {
  const cases = await authored();
  if (UPDATE) {
    rmSync(DIRECTORY, { recursive: true, force: true });
    mkdirSync(DIRECTORY, { recursive: true });
    for (const one of cases) writeFileSync(join(DIRECTORY, `${one.name}.json`), text(one));
    process.stdout.write(`decision requests: rewrote ${cases.length} in contracts/decision-requests/\n`);
  }
  assert.deepEqual(
    readdirSync(DIRECTORY).sort(),
    cases.map((one) => `${one.name}.json`).sort(),
    'the files are the cases',
  );
  for (const one of cases) {
    assert.equal(
      readFileSync(join(DIRECTORY, `${one.name}.json`), 'utf8'),
      text(one),
      `${one.name} differs; run npm run contracts:update and read the diff`,
    );
  }
});

test('a request with findings carries every rule, the first the one the gate answered by, and one handed a finding asks without it', async () => {
  const cases = new Map((await authored()).map((one) => [one.name, one.request as Record<string, unknown>]));
  assert.deepEqual(cases.get('with-findings')?.['localFindings'], [
    { rule: 'git-reset-hard', reading: 'posix' },
    { rule: 'git-push', reading: 'posix' },
  ]);
  assert.deepEqual(cases.get('with-findings-two-readings')?.['localFindings'], [
    { rule: 'git-push', reading: 'posix' },
    { rule: 'git-push', reading: 'powershell' },
  ]);
  assert.equal('localFindings' in (cases.get('without-findings') ?? {}), false, 'no boundary, no member');
  assert.equal(
    'localFindings' in (cases.get('forged-findings-removed') ?? {}),
    false,
    'the forged member is gone',
  );
});

test('every request is held to its expectation by the codec and by the published schema', () => {
  // The schema as the export renders it, which `wire-schema.test.ts` holds byte for byte to the file: read from
  // the file, a run of `contracts:update` that rewrites both would race the rewrite.
  const published = (
    JSON.parse(renderWireSchema(readFileSync(at('src/control/codec.ts'), 'utf8')).text) as {
      schemas: Record<string, Record<string, unknown>>;
    }
  ).schemas['decisionRequest'];
  assert.ok(published !== undefined, 'the published schema names the decision request');
  const { $schema: _dialect, ...schema } = published;
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const files = readdirSync(DIRECTORY).sort();
  assert.ok(
    files.some((file) => file.startsWith('refused.')),
    'CONTROL: a request past a bound is among them',
  );
  for (const file of files) {
    const one = JSON.parse(readFileSync(join(DIRECTORY, file), 'utf8')) as Written;
    assert.equal(
      decisionRequestSchema.safeParse(one.request).success,
      one.expect.valid,
      `${file}: the codec`,
    );
    assert.equal(validate(one.request), one.expect.valid, `${file}: the published schema`);
  }
});
