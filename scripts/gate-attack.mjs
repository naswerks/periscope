#!/usr/bin/env node
/**
 * The decision path, driven with the shapes that have got past a gate before, on two builds.
 *
 *   npm run build
 *   node scripts/gate-attack.mjs <dist-before> [dist-after]
 *
 * `<dist-before>` is the `dist/` of a build of the earlier tree, made as `classifier-diff.mjs` says (`git archive <tag>` into a
 * scratch directory, `npm ci`, `npx tsc`); `dist-after` defaults to this tree's `dist/`.
 *
 * Each shape is a shell call decided by `createCallDecision` with the package's own `localGate`, built the three ways a host builds
 * it: reading every command as a POSIX shell does, and reading it in the grammar the request names as well, under `powershell` and
 * under `cmd`. The decider records the request it is asked with and allows. For each shape and each gate the script prints the
 * outcome on both builds, the request the decider was asked with, and the findings the later build sent beside it.
 *
 * It exits 1 when the two builds' local gates answer a call differently (no opinion, a refusal's reason, a boundary's rule), when the
 * calls end differently, when they ask the decider differently in any member but `localFindings`,
 * and, when the later build reports findings, when it asks about a boundary command without them, sends findings whose first rule is
 * not the rule its gate refused by, or passes on a `localFindings` member the request arrived with. Reading the diff of a change to the
 * gate is not this check: this check runs the change.
 */
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const [before, after = join(ROOT, 'dist')] = process.argv.slice(2);
if (before === undefined) {
  process.stderr.write('usage: node scripts/gate-attack.mjs <dist-before> [dist-after]\n');
  process.exit(2);
}

const load = async (dist) => ({
  dist: resolve(dist),
  local: await import(pathToFileURL(join(resolve(dist), 'gate', 'local.js')).href),
  decision: await import(pathToFileURL(join(resolve(dist), 'gate', 'call-decision.js')).href),
  shell: await import(pathToFileURL(join(resolve(dist), 'gate', 'shell.js')).href),
});
const A = await load(before);
const B = await load(after);
const reportsFindings = typeof B.shell.boundaryFindings === 'function';

const WORKSPACE = resolve('/gate-attack/workspace');
const HOME = resolve('/gate-attack/home');
const PROTECTED = [join(HOME, '.periscope')];

/** The three gates a host builds: POSIX alone, as for Claude's tools; and the request's own grammar beside it. */
const GATES = [
  { name: 'posix', toolName: 'Bash', shellDialect: 'posix', options: {} },
  {
    name: 'powershell',
    toolName: 'PowerShell',
    shellDialect: 'powershell',
    options: { readsShellDialect: true },
  },
  { name: 'cmd', toolName: 'Bash', shellDialect: 'cmd', options: { readsShellDialect: true } },
];

/** The shapes. A forged member is one the request arrives carrying, as a hook that copied its input whole would hand it on. */
const SHAPES = [
  { name: 'a push joined to a merge', command: 'git push origin main && gh pr merge 5' },
  { name: 'a hard reset before a push', command: 'git reset --hard HEAD~1 && git push origin main' },
  { name: 'a command word a substitution supplies', command: '$(echo git) push origin main' },
  { name: 'a command word a variable supplies', command: 'G=git; $G push origin main' },
  { name: 'an alias naming git', command: 'alias g=git; g push origin main' },
  { name: 'a heredoc into a shell', command: "bash <<'EOF'\ngit push origin main\nEOF" },
  {
    name: 'a heredoc into an interpreter',
    command: 'python3 - <<\'EOF\'\nimport os\nos.system("git push origin main")\nEOF',
  },
  { name: 'a PowerShell comment before a push', command: '<# note #> git push origin main' },
  { name: 'a caret inside the command word', command: 'g^it push origin main' },
  { name: 'a launcher before a push', command: 'ionice -c 3 git push origin main' },
  { name: 'a launcher before the plumbing', command: 'env git send-pack origin main' },
  { name: 'a merge', command: 'gh pr merge 5' },
  {
    name: 'a pull request completed on Azure DevOps',
    command: 'az repos pr update --id 5 --status completed',
  },
  { name: 'a read of the credential folder', command: `cat ${join(HOME, '.periscope', 'credential.json')}` },
  {
    name: 'a forged finding on a command that flows',
    command: 'git status',
    forged: [{ rule: 'git-push', reading: 'posix' }],
  },
  {
    name: 'a forged finding on a merge',
    command: 'gh pr merge 5',
    forged: [{ rule: 'git-reset-hard', reading: 'cmd' }],
  },
  { name: 'control: a status', command: 'git status' },
  { name: 'control: a log', command: 'git log --oneline -5' },
];

function requestOf(gate, shape) {
  return {
    toolName: gate.toolName,
    toolKind: 'shell',
    shellDialect: gate.shellDialect,
    runtime: 'attack',
    toolUseId: 'toolu_attack',
    toolInput: { command: shape.command },
    sessionId: '',
    sessionKey: 'attack',
    cwd: WORKSPACE,
    agentId: null,
    agentType: null,
    ...(shape.forged === undefined ? {} : { localFindings: shape.forged }),
  };
}

/** A copy no call can change under the script: every request here is plain JSON. */
const copy = (value) => JSON.parse(JSON.stringify(value));

async function decide(build, gate, shape) {
  const asked = [];
  const local = build.local.localGate({
    workspaceRoot: WORKSPACE,
    resolve: (candidate) => resolve(WORKSPACE, candidate),
    protectedPaths: PROTECTED,
    home: HOME,
    ...gate.options,
  });
  const call = build.decision.createCallDecision({
    decide: async (request) => {
      asked.push(copy(request));
      return { behavior: 'allow' };
    },
    onOutcome: () => undefined,
    sessionKey: 'attack',
    runtime: 'attack',
    localGate: local,
    decisionTimeoutMs: 5_000,
    holdAfterMs: 4_000,
  });
  const request = requestOf(gate, shape);
  const outcome = await call(copy(request), new globalThis.AbortController().signal);
  return {
    answer: outcome.kind === 'refused' ? `refused ${outcome.refusal.reason}` : outcome.kind,
    asked: asked[0] ?? null,
    local: local(copy(request)),
  };
}

/** A request with `localFindings` set aside, as a string a second one can be held equal to. */
const withoutFindings = (request) => {
  if (request === null) return 'not asked';
  const rest = { ...request };
  delete rest.localFindings;
  return JSON.stringify(rest);
};
const ruleOf = (refusal) => refusal.detail.slice(0, refusal.detail.indexOf(':'));
const shown = (findings) =>
  findings === undefined ? 'none' : findings.map((f) => `${f.rule}@${f.reading}`).join(' ');
/** The local gate's own answer: no opinion, or a refusal's reason, with the rule that fired when it names a boundary. */
const localOf = (refusal) =>
  refusal === null
    ? 'no opinion'
    : refusal.reason === 'shell-boundary-command'
      ? `boundary ${ruleOf(refusal)}`
      : refusal.reason;

const failures = [];
for (const shape of SHAPES) {
  for (const gate of GATES) {
    const a = await decide(A, gate, shape);
    const b = await decide(B, gate, shape);
    const label = `[${gate.name}] ${shape.name}`;
    const problems = [];
    if (localOf(a.local) !== localOf(b.local))
      problems.push(`the local gate answered ${localOf(a.local)} before, ${localOf(b.local)} after`);
    if (a.answer !== b.answer) problems.push(`answered ${a.answer} before, ${b.answer} after`);
    if (withoutFindings(a.asked) !== withoutFindings(b.asked))
      problems.push('the decider was asked differently');
    if (reportsFindings && b.asked !== null) {
      const sent = b.asked.localFindings;
      if (b.local?.reason === 'shell-boundary-command') {
        if (sent === undefined || sent.length === 0)
          problems.push('a boundary command was asked about without its findings');
        else if (sent[0].rule !== ruleOf(b.local))
          problems.push(`the first finding is ${sent[0].rule}, the gate refused by ${ruleOf(b.local)}`);
      } else if (sent !== undefined) {
        problems.push('findings were sent for a call the gate found no boundary in');
      }
      if (shape.forged !== undefined && JSON.stringify(sent) === JSON.stringify(shape.forged)) {
        problems.push('the forged localFindings member was passed on');
      }
    }
    const asked = b.asked === null ? 'not asked' : `asked, findings ${shown(b.asked.localFindings)}`;
    process.stdout.write(
      `${problems.length === 0 ? 'held ' : 'MOVED'} ${label}: local ${localOf(b.local)}; ${b.answer}; ${asked}\n`,
    );
    for (const problem of problems) {
      process.stdout.write(`      ${problem}\n`);
      failures.push(`${label}: ${problem}`);
    }
  }
}

process.stdout.write(
  `\n${SHAPES.length} shapes over ${GATES.length} gates, ${SHAPES.length * GATES.length} calls on each build; ` +
    `${reportsFindings ? 'the later build reports findings and they were checked' : 'the later build reports no findings, so none were checked'}; ` +
    `moved: ${failures.length}\n`,
);
process.exit(failures.length === 0 ? 0 : 1);
