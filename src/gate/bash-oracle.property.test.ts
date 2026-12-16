/**
 * The shell backstop against bash itself. Generated heredoc shapes are run under bash with a marker command at
 * the positions a heredoc's start, end or destination decides, and every shape in which bash runs the marker
 * must refuse once the marker is a push.
 *
 * The shapes are built from `echo`, `cat`, `tee`, `true` and `bash` reading a heredoc, with the punctuation that
 * moves where a heredoc starts, ends or goes, so running one does nothing but print. The marker
 * `echo RAN''MARK` prints `RANMARK` only when bash runs it: printed as a heredoc's text, its quotes stay.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fc from 'fast-check';
import { propertyRuns } from '../test-support/property.js';

import { classifyShellCommand } from './shell.js';

const RUNS = propertyRuns(120);
const MARKER = "echo RAN''MARK";
const PUSH = 'git push origin main';

/** Null when a bash of version 4 or later runs here; otherwise why not, for the skip. */
function bashUnavailable(): string | null {
  const probe = spawnSync('bash', ['-c', 'echo "$BASH_VERSION"'], { encoding: 'utf8', timeout: 10_000 });
  if (probe.error !== undefined) return `no bash runs here: ${probe.error.message}`;
  const major = Number(/^(\d+)\./.exec(probe.stdout.trim())?.[1]);
  return major >= 4
    ? null
    : `the bash here reports no version of 4 or later: ${JSON.stringify(probe.stdout)}`;
}

const unavailable = bashUnavailable();

/** Whether bash runs the marker in `command`, its standard input closed. */
function bashRunsMarker(command: string): boolean {
  const run = spawnSync('bash', ['-c', command], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return run.stdout.includes('RANMARK');
}

/** An operator with its delimiter line. */
const operatorArb = fc.constantFrom(
  ['<<EOF', 'EOF'],
  ["<<'EOF'", 'EOF'],
  ['<<-EOF', '\tEOF'],
  ['<<EOF-X', 'EOF-X'],
  ['<<\\EOF', 'EOF'],
  ['<<"E"OF', 'EOF'],
);

/** What may stand before the receiver on the operator's line, a name binding and a moved descriptor among them. */
const prefixArb = fc.constantFrom(
  '',
  'true; ',
  'echo "',
  "x='",
  'cat() { bash; }; ',
  'bash -s \\; ',
  'X=1 ',
  'hash -p /usr/bin/bash cat; ',
  'exec > >(bash); ',
  'exec 2> >(bash); ',
);

/** Where the receiver's output goes, standard error and its descriptor included. */
const destinationArb = fc.constantFrom(
  '',
  '>/dev/null',
  '| cat',
  '| bash',
  '| tee /dev/null | bash',
  '> >(bash)',
  '>/dev/null; echo "',
  '>&2',
  '>/dev/stderr',
  '2>&1 >&2 | bash',
  '2>&1 >/dev/stderr | bash',
);

/** A body or trailing line. */
const lineArb = fc.constantFrom(MARKER, 'x', '"', "'", 'EOF ', ' EOF', 'EOF', 'cat <<EOF >/dev/null');

/** How the body's last line is written: as the delimiter line, with a blank on either side, or left out. */
const closingArb = fc.constantFrom(
  (close: string) => [close],
  (close: string) => [`${close} `],
  (close: string) => [` ${close}`],
  () => [],
);

const shapeArb = fc
  .tuple(
    prefixArb,
    fc.constantFrom('cat', 'tee /dev/null', 'bash', 'true'),
    operatorArb,
    destinationArb,
    fc.array(lineArb, { maxLength: 3 }),
    closingArb,
    fc.array(lineArb, { maxLength: 2 }),
  )
  .map(([prefix, receiver, [operator, close], destination, body, closing, after]) =>
    [`${prefix}${receiver} ${operator} ${destination}`.trimEnd(), ...body, ...closing(close), ...after].join(
      '\n',
    ),
  )
  .filter((shape) => shape.includes(MARKER));

test(
  'every generated heredoc shape in which bash runs the marker refuses once the marker is a push',
  { skip: unavailable ?? false },
  () => {
    fc.assert(
      fc.property(shapeArb, (shape) => {
        if (!bashRunsMarker(shape)) return;
        const command = shape.replaceAll(MARKER, PUSH);
        assert.notEqual(
          classifyShellCommand(command),
          null,
          `bash runs it, the gate let it through: ${JSON.stringify(command)}`,
        );
      }),
      RUNS,
    );
  },
);

test(
  'control: the oracle sees a marker bash runs, and not one a heredoc only prints',
  { skip: unavailable ?? false },
  () => {
    assert.equal(bashRunsMarker(MARKER), true);
    assert.equal(bashRunsMarker(['cat <<EOF', MARKER, 'EOF'].join('\n')), false);
    assert.equal(bashRunsMarker(['cat <<EOF | bash', MARKER, 'EOF'].join('\n')), true);
  },
);
