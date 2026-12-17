/**
 * Pin: `contracts/gate-vectors/` holds the shell classifier's answers for the commands its own tests
 * classify, recorded at the call.
 *
 * A consumer that classifies shell commands itself tests its classifier against these cases rather than
 * against strings copied out of test files this package does not ship. Nobody types an expectation: the
 * gate's tests run once more with a recorder loaded (`src/test-support/gate-recorder.ts`), every command
 * they hand `parseCommand` or `classifyShellCommand` is noted with the reading it was read under, the
 * named shapes of `scripts/classifier-shapes.mjs` join them under every reading, and the classifier
 * answers each one here. A command built from a template is recorded as it ran. The property tests are
 * left out, because their commands are drawn at random.
 *
 * Each case's id is the start of a SHA-256 of its reading and its command, so adding a case moves no
 * other. Accepting a change is `npm run contracts:update`, which sets `PERISCOPE_UPDATE_CONTRACTS=1` and
 * makes this file rewrite the cases before it checks them.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../gate/command.js';
import { classifyShellCommand } from '../gate/shell.js';
import { SHELL_DIALECTS } from '../gate/decision.js';

const at = (relative: string): string => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

const CASES = at('contracts/gate-vectors');
const UPDATE = process.env['PERISCOPE_UPDATE_CONTRACTS'] === '1';

/**
 * The gate's test files that hand the classifier a command. Each must record at least one; a file not
 * named here that starts to is named by the pin, so this list stays the files that classify.
 */
const CLASSIFYING = [
  'call-decision.test.js',
  'codex-local.test.js',
  'command.test.js',
  'local-mcp.test.js',
  'local.test.js',
  'pi-local.test.js',
  'qwen-local.test.js',
  'shell.test.js',
];

/** One published case: the command, the reading it is classified under, and the classifier's answer. */
export interface GateCase {
  readonly id: string;
  readonly command: string;
  readonly reading: string;
  /** The refusal's reason, or null when the command flows. */
  readonly reason: string | null;
  /** The boundary rule that fired, when the reason is `shell-boundary-command`; else null. */
  readonly rule: string | null;
}

interface Recorded {
  readonly file: string;
  readonly calls: readonly { readonly command: string; readonly reading: string }[];
  readonly unattributed: number;
}

/** A recorded file's own name, whatever the separators of the path it was recorded under. */
const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path;

const idOf = (reading: string, command: string): string =>
  createHash('sha256').update(`${reading}\n${command}`).digest('hex').slice(0, 16);

/** The classifier's answer for one command under one reading. */
function caseOf(command: string, reading: string): GateCase {
  const found = classifyShellCommand(
    command,
    parseCommand(command, reading as (typeof SHELL_DIALECTS)[number]),
  );
  const boundary = found?.reason === 'shell-boundary-command';
  return {
    id: idOf(reading, command),
    command,
    reading,
    reason: found?.reason ?? null,
    rule: boundary ? found.detail.slice(0, found.detail.indexOf(':')) : null,
  };
}

/** The gate's tests run again with the recorder loaded, each in a process of its own. */
function record(): readonly Recorded[] {
  const files = readdirSync(at('dist/gate'))
    .filter(
      (name) =>
        name.endsWith('.test.js') && !name.endsWith('.property.test.js') && !name.endsWith('.live.test.js'),
    )
    .sort();
  const directory = mkdtempSync(join(tmpdir(), 'periscope-gate-record-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Run as a suite of its own, not as a child of this one, on the suite's pinned seed.
    delete env['NODE_TEST_CONTEXT'];
    delete env['PERISCOPE_FC_SEED'];
    env['PERISCOPE_GATE_RECORD_DIR'] = directory;
    const recorder = pathToFileURL(at('dist/test-support/gate-recorder.js')).href;
    env['NODE_OPTIONS'] = `${env['NODE_OPTIONS'] ?? ''} --import=${recorder}`.trim();
    const run = spawnSync(process.execPath, ['--test', ...files.map((name) => at(`dist/gate/${name}`))], {
      cwd: at('.'),
      env,
      encoding: 'utf8',
      timeout: 300_000,
    });
    assert.equal(
      run.status,
      0,
      `the gate's tests failed under the recorder:\n${run.stdout.slice(-3000)}\n${run.stderr}`,
    );
    const recorded = readdirSync(directory).map(
      (name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as Recorded,
    );
    const seen = new Set(recorded.map((one) => fileName(one.file)));
    assert.deepEqual(
      files.filter((name) => !seen.has(name)),
      [],
      'every gate test file ran under the recorder',
    );
    return recorded;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The named shapes, under every reading. */
async function namedShapes(): Promise<{ command: string; reading: string }[]> {
  const shapes = (await import(pathToFileURL(at('scripts/classifier-shapes.mjs')).href)) as {
    NAMED: readonly string[];
    MUST_FLOW: readonly (readonly [string, ...unknown[]])[];
    MUST_REFUSE: readonly (readonly [string, ...unknown[]])[];
  };
  const commands = [
    ...shapes.NAMED,
    ...[...shapes.MUST_FLOW, ...shapes.MUST_REFUSE].map(([command]) => command),
  ];
  return commands.flatMap((command) => SHELL_DIALECTS.map((reading) => ({ command, reading })));
}

/** One file per reading, one case per line, sorted by command. */
function render(cases: readonly GateCase[], reading: string): string {
  const lines = cases
    .filter((one) => one.reading === reading)
    .sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0))
    .map((one) => `    ${JSON.stringify(one)}`);
  return `{\n  "reading": ${JSON.stringify(reading)},\n  "cases": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

test("the published gate cases are the classifier's answers for the commands its tests classify", async () => {
  const recorded = record();
  const counts = new Map<string, number>();
  for (const one of recorded)
    counts.set(fileName(one.file), (counts.get(fileName(one.file)) ?? 0) + one.calls.length);
  assert.deepEqual(
    CLASSIFYING.filter((file) => (counts.get(file) ?? 0) === 0),
    [],
    'a file that classifies recorded nothing: the recorder did not load, or the file stopped classifying',
  );
  assert.deepEqual(
    [...counts].filter(([file, count]) => count > 0 && !CLASSIFYING.includes(file)).map(([file]) => file),
    [],
    'a gate test file now classifies: name it in CLASSIFYING',
  );
  assert.equal(
    recorded.reduce((sum, one) => sum + one.unattributed, 0),
    0,
    'a classification of a parse the recorder did not see: its reading is unknown',
  );

  const calls = new Map<string, { command: string; reading: string }>();
  for (const call of [...recorded.flatMap((one) => one.calls), ...(await namedShapes())]) {
    calls.set(`${call.reading}\n${call.command}`, call);
  }
  const cases = [...calls.values()].map((call) => caseOf(call.command, call.reading));
  assert.equal(new Set(cases.map((one) => one.id)).size, cases.length, 'no two cases share an id');

  if (UPDATE) {
    mkdirSync(CASES, { recursive: true });
    for (const reading of SHELL_DIALECTS)
      writeFileSync(join(CASES, `${reading}.json`), render(cases, reading));
    process.stdout.write(`gate cases: rewrote ${cases.length} cases in contracts/gate-vectors/\n`);
  }
  for (const reading of SHELL_DIALECTS) {
    assert.equal(
      readFileSync(join(CASES, `${reading}.json`), 'utf8'),
      render(cases, reading),
      `contracts/gate-vectors/${reading}.json differs from what the tests classify now; run npm run contracts:update and read the diff`,
    );
  }
});

test("every published case is the classifier's answer, read back from the files", () => {
  for (const reading of SHELL_DIALECTS) {
    const published = JSON.parse(readFileSync(join(CASES, `${reading}.json`), 'utf8')) as {
      cases: GateCase[];
    };
    assert.ok(published.cases.length > 100, `${reading}: the cases are read (${published.cases.length})`);
    for (const one of published.cases) {
      assert.equal(one.id, idOf(one.reading, one.command), `${one.id}: its id is its reading and command`);
      assert.deepEqual(
        caseOf(one.command, one.reading),
        one,
        `${one.id}: the classifier answers it differently`,
      );
    }
  }
});

test('control: a case whose answer moved is named by its id', () => {
  const one = caseOf('gh pr merge 5', 'posix');
  assert.equal(one.rule, 'gh-pr-merge');
  const moved = { ...one, reason: null, rule: null };
  assert.notDeepEqual(caseOf(moved.command, moved.reading), moved, 'the read-back above names this case');
});
