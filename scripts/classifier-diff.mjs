#!/usr/bin/env node
/**
 * Every answer of the shell classifier, measured before a change and after it.
 *
 *   npm run build
 *   node scripts/classifier-diff.mjs <dist-before> [dist-after] [--samples <n>] [--json <file>]
 *
 * `<dist-before>` is the `dist/` of a build of the earlier tree (extract a tag with `git archive <tag>`
 * into a scratch directory, `npm ci`, `npx tsc`); `dist-after` defaults to this tree's `dist/`.
 *
 * The corpus is every quoted literal longer than two characters in `src/gate/*.test.ts`, the named shapes
 * in `classifier-shapes.mjs`, and 40,000 commands drawn from a fixed seed, so two runs over the same
 * builds print the same report. Each command is parsed and classified under the POSIX, PowerShell and `cmd` readings, as the
 * local gate reads them. The report counts what changed, prints every refusal that now flows, and groups
 * the new refusals and the changed reasons by the rule that answers after the change, with samples. The
 * named controls are answers the later build must give whatever the earlier one gave: `MUST_FLOW` in the
 * readings each names, and `MUST_REFUSE` with the reason or rule each names. Every control that does not
 * hold is printed, and the script exits 1 when any does. `--json` writes every change, for a reviewer to
 * read in full.
 *
 * A change to `src/gate/` states what it lets an agent reach and what it stops; this is the measurement
 * of that sentence. A move nobody predicted is a finding about the change. It is run by hand: nothing in
 * `package.json` or CI runs it, and it reads `parseCommand` and `classifyShellCommand` only, not the local
 * gate's protected-path check.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MUST_FLOW, MUST_REFUSE, NAMED } from './classifier-shapes.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  if (at === -1) return fallback;
  const value = args[at + 1];
  args.splice(at, 2);
  return value;
};
const sampleCount = Number(option('--samples', '12'));
const jsonPath = option('--json', null);
const [before, after = join(ROOT, 'dist')] = args;
if (before === undefined) {
  process.stderr.write(
    'usage: node scripts/classifier-diff.mjs <dist-before> [dist-after] [--samples <n>] [--json <file>]\n',
  );
  process.exit(2);
}

const load = async (dist) => ({
  shell: await import(pathToFileURL(join(resolve(dist), 'gate', 'shell.js')).href),
  command: await import(pathToFileURL(join(resolve(dist), 'gate', 'command.js')).href),
});
const A = await load(before);
const B = await load(after);

// ---------------------------------------------------------------------------
// The corpus.
// ---------------------------------------------------------------------------

const corpus = new Set();

const testsDir = join(ROOT, 'src', 'gate');
for (const name of readdirSync(testsDir).filter((entry) => entry.endsWith('.test.ts'))) {
  const text = readFileSync(join(testsDir, name), 'utf8');
  for (const match of text.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n$]|\\.)*)`/g)) {
    const literal = (match[1] ?? match[2] ?? match[3] ?? '').replace(/\\(.)/g, '$1');
    if (literal.length > 2) corpus.add(literal);
  }
}

for (const command of NAMED) corpus.add(command);

for (const [command] of [...MUST_FLOW, ...MUST_REFUSE]) corpus.add(command);

let seed = 7;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (items) => items[Math.floor(random() * items.length)];
const WORDS = [
  'git',
  'gh',
  'az',
  'env',
  'ssh',
  'push',
  'remote',
  'branch',
  '-d',
  '-D',
  'status',
  'log',
  'diff',
  'config',
  'worktree',
  'list',
  'send-pack',
  'git-send-pack.exe',
  'C:/Program',
  'Files/Git/git-core/git-send-pack.exe',
  'repos',
  'pr',
  'update',
  '--status',
  '"--status"',
  'completed',
  'active',
  '--description',
  '"notes"',
  '"- fixed"',
  'merge',
  'origin',
  'main',
  '-C',
  'C:/My',
  'Repos/x',
  'bash',
  '-c',
  'xargs',
  'timeout',
  '10',
  'rg',
  'echo',
  '#',
  ';',
  '&&',
  '|',
  '"',
  "'",
  '\\',
  '\\\\',
  'a.b',
  'logs/pre-push.log',
  '$(',
  ')',
  '`',
  '$(echo git)',
  '`echo git`',
  '$VAR',
  '$G',
  'G=git;',
  'az.cmd',
  'git.cmd',
  '.cmd',
  '.bat',
  '--sort',
  '-committerdate',
  '--sort=-committerdate',
  '--format=',
  '--contains',
  '\\ #',
  'ssh build-host',
  'timeout 10',
  'reset',
  '--hard',
];
const UNITS = [
  'g',
  'i',
  't',
  ' ',
  '\\',
  '"',
  "'",
  '#',
  ';',
  '|',
  '&',
  '-',
  '/',
  'push',
  'git',
  '\t',
  '\n',
  '$',
  '(',
  ')',
  '`',
  '{',
  '}',
  '=',
  'd',
  '.cmd',
];
for (let i = 0; i < 40000; i += 1) {
  if (i % 2 === 0) {
    const joiner = random() < 0.3 ? '\\ ' : ' ';
    corpus.add(Array.from({ length: 1 + Math.floor(random() * 7) }, () => pick(WORDS)).join(joiner));
  } else {
    corpus.add(Array.from({ length: 1 + Math.floor(random() * 24) }, () => pick(UNITS)).join(''));
  }
}

// ---------------------------------------------------------------------------
// The measurement.
// ---------------------------------------------------------------------------

const answerOf = (module, command, dialect) => {
  const parsed = module.command.parseCommand(command, dialect);
  const found = module.shell.classifyShellCommand(command, parsed);
  return found === null ? 'flows' : `${found.reason}: ${found.detail}`;
};
/** The reason and, for a boundary refusal, the rule: what a group of changes is keyed on. */
const keyOf = (answer) => {
  if (answer === 'flows') return 'flows';
  const [reason, rest] = answer.split(': ');
  return reason === 'shell-boundary-command' ? `${reason} ${rest}` : reason;
};

const changes = [];
for (const command of corpus) {
  for (const dialect of ['posix', 'powershell', 'cmd']) {
    const was = answerOf(A, command, dialect);
    const is = answerOf(B, command, dialect);
    if (was !== is) changes.push({ command, dialect, before: was, after: is });
  }
}

const loosened = changes.filter((change) => change.after === 'flows');
const tightened = changes.filter((change) => change.before === 'flows');
const moved = changes.filter((change) => change.before !== 'flows' && change.after !== 'flows');

const show = (change) =>
  `  ${change.dialect}: ${JSON.stringify(change.command)}\n` +
  `      before ${change.before.slice(0, 100)}\n      after  ${change.after.slice(0, 100)}`;

const grouped = (list, keyFor) => {
  const groups = new Map();
  for (const change of list) {
    const key = keyFor(change);
    groups.set(key, [...(groups.get(key) ?? []), change]);
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
};

console.log(`corpus ${corpus.size} commands x 3 readings (${corpus.size * 3} answers)`);
console.log(
  `answers changed: ${changes.length} ` +
    `(refused->flows ${loosened.length}, flows->refused ${tightened.length}, ` +
    `refusal->other refusal ${moved.length})`,
);
console.log(`\nrefused->flows, every one (${loosened.length}):`);
for (const change of loosened) console.log(show(change));
console.log(`\nflows->refused, by the answer after (${tightened.length}):`);
for (const [key, list] of grouped(tightened, (change) => keyOf(change.after))) {
  console.log(`${key}: ${list.length}`);
  for (const change of list.slice(0, sampleCount)) console.log(show(change));
}
console.log(`\nrefusal->other refusal, by before -> after (${moved.length}):`);
for (const [key, list] of grouped(moved, (change) => `${keyOf(change.before)} -> ${keyOf(change.after)}`)) {
  console.log(`${key}: ${list.length}`);
  for (const change of list.slice(0, sampleCount)) console.log(show(change));
}
const failed = [
  ...MUST_FLOW.flatMap(([command, dialects]) =>
    dialects
      .map((dialect) => ({ command, dialect, want: 'flows', got: answerOf(B, command, dialect) }))
      .filter((control) => control.got !== 'flows'),
  ),
  ...MUST_REFUSE.flatMap(([command, dialects, want]) =>
    dialects
      .map((dialect) => ({ command, dialect, want, got: answerOf(B, command, dialect) }))
      .filter((control) => !control.got.startsWith(want)),
  ),
];
const controls = MUST_FLOW.length + MUST_REFUSE.length;
console.log(
  `\nnamed controls: ${MUST_FLOW.length} must flow, ${MUST_REFUSE.length} must refuse; not held: ${failed.length}`,
);
for (const control of failed) {
  console.log(
    `  ${control.dialect}: ${JSON.stringify(control.command)}\n      want ${control.want}\n      got  ${control.got.slice(0, 100)}`,
  );
}
if (controls === 0 || failed.length > 0) process.exitCode = 1;
if (jsonPath !== null) writeFileSync(jsonPath, `${JSON.stringify(changes, null, 2)}\n`);
