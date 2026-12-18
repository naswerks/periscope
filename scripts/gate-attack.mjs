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
 *
 * The adapter arm drives the same shapes through each runtime's session gate as the host builds it: Claude's PreToolUse hook, Codex's
 * and pi's hook channels, Qwen Code's `can_use_tool`, opencode's held shell call, and Copilot's hook, on the hook's one reading and
 * on a request whose own arguments are the shape while its hook announced a status. Each is handed a local gate built with that
 * runtime's options. It exits 1 when the two builds answer a call differently or ask the decider differently in any member but
 * `localFindings`, and, on the later build, when a call the local gate finds a boundary in is asked about without its findings, with a
 * first finding that is not the gate's rule, or when a call it finds none in carries some.
 */
import { connect } from 'node:net';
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
const reportsFindings = typeof B.local.localFindingsOf === 'function';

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
    `moved: ${failures.length}\n\n`,
);

// ── The adapter arm: each shape through each runtime's session gate ──────────────────────────────────────────────────────────

/** A build's session gates and what they need, or null for a build that has not all of them. */
async function adapters(build) {
  const at = (path) => import(pathToFileURL(join(build.dist, path)).href);
  try {
    return {
      claude: await at('gate/gate.js'),
      exchange: await at('gate/hook-exchange.js'),
      kinds: await at('gate/tool-kind.js'),
      codex: await at('host/codex-gate.js'),
      pi: await at('host/pi-gate.js'),
      qwen: await at('host/qwen-gate.js'),
      opencode: await at('host/opencode-gate.js'),
      copilot: await at('host/copilot-gate.js'),
    };
  } catch {
    return null;
  }
}

const TIMINGS = { decisionTimeoutMs: 5_000, holdAfterMs: 4_000 };
const quiet = { onOutcome: () => undefined, onDegrade: () => undefined, onSpawnDegrades: () => undefined };
/** The status a Copilot hook announces when the request under its id carries the shape. */
const ANNOUNCED_STATUS = 'git status';

/** The local gate a host builds for a session of `runtime` (`host.ts`), with this script's roots. */
function hostLocalGate(build, runtime) {
  const families = {
    claude: {},
    codex: { toolFamilies: build.local.CODEX_TOOL_FAMILIES, readsShellDialect: true, checksShellCwd: true },
    pi: {
      toolFamilies: build.local.PI_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesWritesAgainstCallCwd: true,
    },
    'qwen-code': {
      toolFamilies: build.local.QWEN_TOOL_FAMILIES,
      readsShellDialect: true,
      checksShellDirectory: true,
    },
    opencode: {
      toolFamilies: build.local.OPENCODE_TOOL_FAMILIES,
      readsShellDialect: true,
      checksShellCwd: true,
      resolvesWritesAgainstCallCwd: true,
    },
    copilot: {
      toolFamilies: build.local.COPILOT_TOOL_FAMILIES,
      readsShellDialect: true,
      resolvesWritesAgainstCallCwd: true,
    },
  }[runtime];
  return build.local.localGate({
    workspaceRoot: WORKSPACE,
    resolve: (candidate) => resolve(WORKSPACE, candidate),
    protectedPaths: PROTECTED,
    home: HOME,
    resolvesAgainstCallCwd: true,
    ...families,
  });
}

/** A decider that records each request it is asked with and allows it. */
function recorder() {
  const asked = [];
  return {
    asked,
    decide: async (request) => {
      asked.push(copy(request));
      return { behavior: 'allow' };
    },
  };
}

/** Ask a hook channel about one call, as a runtime's hook process does; the answer's body, or null. */
function askChannel(exchange, address, token, runtime, event) {
  return new Promise((settle) => {
    const socket = connect(address);
    let answer = '';
    socket.on('connect', () =>
      socket.write(
        `${JSON.stringify({ v: exchange.HOOK_EXCHANGE_VERSION, kind: 'decide', token, nonce: 'nonce', runtime, event })}\n`,
      ),
    );
    socket.on('data', (chunk) => (answer += chunk.toString('utf8')));
    socket.on('close', () => settle(exchange.readHookAnswer(answer.trim(), token, 'nonce')));
    socket.on('error', () => settle(null));
  });
}

/** A refusal's or deny's words, to its reason. */
const wordOf = (text) =>
  typeof text === 'string' ? text.slice(0, Math.max(0, text.indexOf(':'))) || text : '';
const hookAnswer = (body) =>
  body === null || typeof body !== 'object'
    ? 'no answer'
    : body.allow === true
      ? 'allow'
      : `refused ${wordOf(body.reason)}`;

/**
 * Each runtime's session gate, driven with one shape. Each answers what the runtime was told, and the requests its decider was
 * asked with; `hooked` is the arguments Copilot's hook announced, when they are not the shape's.
 */
const SESSION_GATES = [
  {
    name: 'claude',
    runtime: 'claude',
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const hooks = mods.claude.permissionHooks({
        sessionKey: 'attack',
        decide,
        onOutcome: () => undefined,
        localGate: hostLocalGate(build, 'claude'),
        ...TIMINGS,
      });
      const output = await hooks.PreToolUse[0].hooks[0](
        {
          hook_event_name: 'PreToolUse',
          session_id: 'attack',
          transcript_path: join(WORKSPACE, 't.jsonl'),
          cwd: WORKSPACE,
          tool_name: 'Bash',
          tool_input: { command },
          tool_use_id: 'toolu_attack',
        },
        'toolu_attack',
        { signal: new globalThis.AbortController().signal },
      );
      // An allow writes no decision unless the gate grants on allow, so the session's own permissions go on as before.
      const specific = output.hookSpecificOutput ?? {};
      const answer =
        specific.permissionDecision === 'deny'
          ? `refused ${wordOf(specific.permissionDecisionReason)}`
          : String(specific.permissionDecision ?? 'no deny');
      return { answer, asked };
    },
  },
  {
    name: 'codex',
    runtime: 'codex',
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const gate = mods.codex.createCodexSessionGate({
        sessionKey: 'attack',
        cwd: WORKSPACE,
        decide,
        localGate: hostLocalGate(build, 'codex'),
        ...TIMINGS,
        hooksPath: join(WORKSPACE, 'codex-home', 'hooks.json'),
        version: 'attack',
        ...quiet,
      });
      try {
        await gate.ready();
        const body = await askChannel(
          mods.exchange,
          gate.env[mods.exchange.HOOK_CHANNEL_VARIABLE],
          gate.env[mods.exchange.HOOK_TOKEN_VARIABLE],
          'codex',
          {
            session_id: 'attack',
            turn_id: 'turn-1',
            cwd: WORKSPACE,
            hook_event_name: 'PreToolUse',
            model: 'attack',
            permission_mode: 'default',
            tool_name: 'Bash',
            tool_input: { command },
            tool_use_id: 'call_attack',
          },
        );
        return { answer: hookAnswer(body), asked };
      } finally {
        gate.close();
      }
    },
  },
  {
    name: 'pi',
    runtime: 'pi',
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const gate = mods.pi.createPiSessionGate({
        sessionKey: 'attack',
        cwd: WORKSPACE,
        decide,
        localGate: hostLocalGate(build, 'pi'),
        ...TIMINGS,
        version: 'attack',
        ...quiet,
      });
      try {
        await gate.ready();
        gate.identify('attack');
        const body = await askChannel(mods.exchange, gate.address, gate.token, 'pi', {
          toolName: 'bash',
          toolCallId: 'call_attack',
          input: { command },
        });
        return { answer: hookAnswer(body), asked };
      } finally {
        gate.close();
      }
    },
  },
  {
    name: 'qwen-code',
    runtime: 'qwen-code',
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const gate = mods.qwen.createQwenSessionGate({
        sessionKey: 'attack',
        cwd: WORKSPACE,
        decide,
        localGate: hostLocalGate(build, 'qwen-code'),
        ...TIMINGS,
        askRules: ['run_shell_command'],
        ...quiet,
        platform: 'linux',
      });
      gate.identify('attack');
      gate.spawnedWith({ SHELL: '/bin/bash' });
      const answered = await gate.decide(
        {
          subtype: 'can_use_tool',
          tool_name: 'run_shell_command',
          tool_use_id: 'call_attack',
          input: { command },
          permission_suggestions: null,
          blocked_path: null,
        },
        new globalThis.AbortController().signal,
      );
      const response = answered.response ?? {};
      const answer = response.behavior === 'allow' ? 'allow' : `refused ${wordOf(response.message)}`;
      return { answer, asked };
    },
  },
  {
    name: 'opencode',
    runtime: 'opencode',
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const gate = mods.opencode.createOpencodeSessionGate({
        sessionKey: 'attack',
        cwd: WORKSPACE,
        decide,
        localGate: hostLocalGate(build, 'opencode'),
        ...TIMINGS,
        servers: [],
        ...quiet,
      });
      gate.identify('ses_attack');
      gate.useShell('/bin/bash');
      const answered = await gate.decideHeld({
        tool: 'shell',
        sessionID: 'ses_attack',
        callId: 'call_attack',
        input: { command },
      });
      const answer = answered.decision === 'once' ? 'allow' : `refused ${wordOf(answered.message)}`;
      return { answer, asked };
    },
  },
  ...[false, true].map((twoReadings) => ({
    name: twoReadings ? "copilot, the request's own arguments" : "copilot, the hook's one reading",
    runtime: 'copilot',
    twoReadings,
    async drive(build, mods, command) {
      const { asked, decide } = recorder();
      const gate = mods.copilot.createCopilotSessionGate({
        sessionKey: 'attack',
        cwd: WORKSPACE,
        decide,
        localGate: hostLocalGate(build, 'copilot'),
        ...TIMINGS,
        servers: [],
        ...quiet,
        probeId: () => 'attack',
      });
      const announced = twoReadings ? ANNOUNCED_STATUS : command;
      gate.preToolUse({
        sessionId: 'main',
        toolCallId: 'call_attack',
        toolName: 'bash',
        toolArgs: { command: announced },
        workingDirectory: WORKSPACE,
      });
      const answered = await gate.decide({
        kind: 'hook',
        toolCallId: 'call_attack',
        toolName: 'bash',
        toolArgs: { command },
        hookMessage: mods.copilot.COPILOT_HOOK_REASON,
        workingDirectory: WORKSPACE,
      });
      const answer = answered.kind === 'approve-once' ? 'allow' : `refused ${wordOf(answered.feedback)}`;
      return { answer, asked };
    },
  })),
];

/**
 * What the local gate a host builds answers for the request the decider was asked with: for Copilot's two readings, the hook's
 * arguments, and the request's own when those raise nothing.
 */
function expectedLocal(build, gate, asked, command) {
  const local = hostLocalGate(build, gate.runtime);
  const bare = { ...asked };
  delete bare.localFindings;
  const first = local(copy(bare));
  if (!gate.twoReadings || first !== null) return first;
  return local({ ...copy(bare), toolInput: { command } });
}

const adapterFailures = [];
const [adaptersA, adaptersB] = [await adapters(A), await adapters(B)];
const ADAPTER_SHAPES = SHAPES.filter((shape) => shape.forged === undefined);
if (adaptersA === null || adaptersB === null) {
  process.stdout.write(
    `the adapter arm did not run: the ${adaptersA === null ? 'earlier' : 'later'} build has not every session gate\n`,
  );
} else {
  for (const shape of ADAPTER_SHAPES) {
    for (const gate of SESSION_GATES) {
      const a = await gate.drive(A, adaptersA, shape.command);
      const b = await gate.drive(B, adaptersB, shape.command);
      const label = `[${gate.name}] ${shape.name}`;
      const problems = [];
      if (a.answer !== b.answer) problems.push(`answered ${a.answer} before, ${b.answer} after`);
      if (a.asked.length !== b.asked.length)
        problems.push(`asked ${a.asked.length} times before, ${b.asked.length} after`);
      else if (a.asked.some((request, i) => withoutFindings(request) !== withoutFindings(b.asked[i])))
        problems.push('the decider was asked differently');
      const askedB = b.asked[0] ?? null;
      if (reportsFindings && askedB !== null) {
        const sent = askedB.localFindings;
        const local = expectedLocal(B, gate, askedB, shape.command);
        if (local?.reason === 'shell-boundary-command') {
          if (sent === undefined || sent.length === 0)
            problems.push('a boundary command was asked about without its findings');
          else if (sent[0].rule !== ruleOf(local))
            problems.push(`the first finding is ${sent[0].rule}, the gate refused by ${ruleOf(local)}`);
        } else if (sent !== undefined) {
          problems.push('findings were sent for a call the gate found no boundary in');
        }
      }
      const asked = askedB === null ? 'not asked' : `asked, findings ${shown(askedB.localFindings)}`;
      process.stdout.write(`${problems.length === 0 ? 'held ' : 'MOVED'} ${label}: ${b.answer}; ${asked}\n`);
      for (const problem of problems) {
        process.stdout.write(`      ${problem}\n`);
        adapterFailures.push(`${label}: ${problem}`);
      }
    }
  }
  process.stdout.write(
    `\n${ADAPTER_SHAPES.length} shapes through ${SESSION_GATES.length} session gates, ` +
      `${ADAPTER_SHAPES.length * SESSION_GATES.length} calls on each build; moved: ${adapterFailures.length}\n`,
  );
}
process.exit(failures.length + adapterFailures.length === 0 ? 0 : 1);
