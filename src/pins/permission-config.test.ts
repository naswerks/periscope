/**
 * THE CONFIG PIN: no module in this package sets an option that alters permission outcomes.
 *
 * The gate is `PreToolUse`, and it is only THE permission mechanism while nothing else in the
 * composed options can quietly answer first. Ten lanes can:
 *
 *   permissionMode            'acceptEdits' and 'auto' auto-approve classes of call; 'bypassPermissions'
 *                             skips the remaining checks entirely
 *   settings                  object OR path, and the HIGHEST user precedence — can carry permissions.allow
 *   managedSettings           the same, from policy
 *   toolAliases               redirects a tool name AFTER the model emits it, so a gate matching on
 *                             tool_name sees the alias source while the TARGET executes. Silent
 *   permissionPromptToolName  reroutes prompts to an MCP tool
 *   allowedTools / disallowedTools   pre-answer by name
 *   canUseTool                a second decider, which the SDK then SHADOWS under several configs
 *   permissionPrompts         'none' denies every call that would have prompted, before anyone is asked
 *
 * This is the second of two checks, and the weaker one. The strong check is structural:
 * `AGENT_PROCESS_REQUEST_KEYS` is declared `satisfies Record<keyof AgentProcessRequest, true>`, so
 * making any of the ten composable breaks the build (pinned in `host/agent-process.test.ts`). This
 * scan exists because the two fail for different reasons: a type cannot see a module that reaches
 * past the composer, and a scan cannot see a type. Two mechanisms, one invariant.
 *
 * `permissionMode` is scanned separately. It is the one lane with a legitimate appearance:
 * `readInitFacts` lifts it off `system/init` as part of the per-spawn receipt and `session.ts`
 * carries it on the handle, so `permissionMode: facts.permissionMode` is evidence being recorded,
 * not configuration being set, and no pattern distinguishes that from setting an option without
 * knowing which object it lands in. Rather than widen the pattern until it stops firing (which
 * would quietly stop covering the other nine), the word gets its own assertion: it may appear only
 * in the modules that carry it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sourceFiles } from './walk.js';
import { SHADOWING_LANES, claudeSettings } from '../host/agent-process.js';

/**
 * The nine that have no legitimate appearance anywhere in this package.
 *
 * Derived from the compile pin's list rather than written twice: a hand-copied list once named an
 * option the SDK does not have (`permissionPrompt`) while missing one it does (`permissions`, a
 * real `Options` member carrying `allow`/`deny` rules), so the scan half had a hole exactly where a
 * real option lives. The agreement test below keeps the two sets identical.
 */
const SHADOWING_OPTIONS = SHADOWING_LANES.filter((lane) => lane !== 'permissionMode');

/**
 * `key: value`, `key = value` or `obj.key = value`: an option being set, not a word mentioned.
 *
 * The `.` in the leading class matters: without it the pattern matches `allowedTools: x` and misses
 * `options.allowedTools = x`, the same shadowing spelled the way anyone mutating an already-built
 * object would spell it. The control below asserts the predicate against real offenders.
 *
 * The class excludes a backtick, so naming these options in a doc comment (as the comment above
 * does) is not a violation. Prose explains the rule; only code can break it.
 *
 * It errs both ways: a local variable named like an option (`settings = x`, `settings => x`) fires it,
 * and a quoted key (`'allowedTools': x`), a shorthand property (`{ settings }`) or a computed key passes.
 */
const SETS = new RegExp(String.raw`(?:^|[\s{,(.])(${SHADOWING_OPTIONS.join('|')})\s*[:=][^:=]`);

/**
 * `permissionMode` is composable, for CLI parity: a session here exposes what `claude` exposes,
 * with bypass as the default. The gate never depended on the mode. Its authority is the
 * `PreToolUse` hook, which the SDK fires under every mode, so opening the lane moves no permission
 * decision out of this host. What this pin holds: the mode reaches the SDK through exactly these
 * modules (the wire types, the codec, the narrowing reader, which refuses an unknown mode by name,
 * the process that hands it to `query()`/`setPermissionMode`, the session handle, the registry and
 * the host's dispatch) and never from a settings file or a rule list (those nine lanes stay
 * closed, above).
 */
const MODE_MODULES = [
  'control/codec.ts',
  'control/frames.ts',
  'host/agent-process.ts',
  // The Claude fact lift reports the mode the agent stated on its init inside the receipt it puts on
  // the wire: evidence read off the agent's own message, as session.ts carries it. It sets nothing.
  'host/claude-facts.ts',
  // composeSession reads the requested mode for the one exception to `permission-grant-shadows-settings`
  // (bypass) through `isBypassMode`; it never names a mode.
  'host/host.ts',
  // The Codex process hands the requested mode to Codex as its own approval policy and sandbox, at the
  // thread's start and at the next turn, through the map the narrowing reader holds; it names no mode.
  'host/codex-process.ts',
  // The Codex fact lift reports, inside the receipt, the approval word the server answered with:
  // evidence read off the runtime's own answer, as the Claude lift reads the agent's. It sets nothing.
  'host/codex-facts.ts',
  // The Qwen Code process hands the requested mode to the CLI as its own approval mode, at the start and
  // on a configure, through the map the narrowing reader holds; it names no mode.
  'host/qwen-process.ts',
  // The Qwen Code fact lift reports, inside the receipt, the approval mode the CLI's init states: evidence
  // read off the runtime's own message. It sets nothing.
  'host/qwen-facts.ts',
  // The pi process refuses a requested mode by name: pi has none. It hands no mode to anything.
  'host/pi-process.ts',
  // The pi fact lift states, inside the receipt, that pi has no mode in force. It sets nothing.
  'host/pi-facts.ts',
  // The Copilot process maps the requested mode onto Copilot's agent mode (`default` is `interactive`,
  // `plan` is `plan`), refuses any other by name, and creates every session in the permission mode
  // `manual` alone, in which every call asks.
  'host/copilot-process.ts',
  // The Copilot seam declares the session configuration's `permissionMode: 'manual'`, the one mode this
  // host composes, and the runtime's own answer to it. It sets nothing.
  'host/copilot-sdk.ts',
  // The Copilot read-back holds the mode the runtime reports to `manual`, and refuses the open otherwise:
  // evidence read off the runtime's own answer. It sets nothing.
  'host/copilot-home.ts',
  // The Copilot fact lift states, inside the receipt, the agent mode the runtime reports. It sets nothing.
  'host/copilot-facts.ts',
  // The opencode process maps the requested mode onto opencode's agent (`default` is `build`, `plan` is
  // `plan`) and refuses any other by name; the rules every session is created with stay this host's, so
  // every call asks whatever the agent.
  'host/opencode-process.ts',
  // The opencode fact lift states, inside the receipt, the agent the session runs as. It sets nothing.
  'host/opencode-facts.ts',
  'host/wire-request.ts',
  'sessions/registry.ts',
  'sessions/session.ts',
];

/**
 * The appearances of a shadowing word that are not an SDK option, each in a module that holds none, each
 * exempt for its one word alone; every other lane is still scanned there.
 * - The answer to Codex's permission request carries the profile it grants under the key `permissions`,
 *   and that profile is always empty.
 * - The settings this host writes for a Qwen Code session carry its rules under `permissions`, and the
 *   only rules written are `ask` rules: each sends a call to this host's gate, so none can answer one.
 * - The `initialize` request this host sends Qwen Code's CLI names its permission timeout `canUseTool`:
 *   how long the CLI waits for this host's answer, never a second decider.
 * - The Copilot seam's structural interface declares the session RPC's `permissions` namespace, which this
 *   host only reads (the mode, the approve-all grants, the allowed paths); it sets `manual` once, through
 *   the session's configuration at create. A later setter called through that namespace is a new carrier,
 *   and comes back to this pin.
 * - The same seam declares the client RPC's `managedSettings` namespace, of which this host calls `read`
 *   alone: what the machine's managed settings hold, asked in the look for a policy hook. It hands the
 *   runtime no settings.
 * - The rules this host writes for an opencode session, in its configuration and at its create, are carried
 *   under `permissions`, and they are `* * ask` followed by denials alone: each sends a call to this host's
 *   gate or refuses a tool this host turns off, so none can answer one with an allow. The seam's structural
 *   interface declares the same key, and the process reads it back. An allow rule written there is a new
 *   lane, and comes back to this pin.
 * - An opencode session's model provider carries its base URL and its key under `settings`: the provider's
 *   connection, opencode's word, with no permission in it.
 */
const NOT_OPTIONS: readonly { readonly file: string; readonly option: string }[] = [
  { file: 'host/codex-answers.ts', option: 'permissions' },
  { file: 'host/qwen-home.ts', option: 'permissions' },
  { file: 'host/qwen-process.ts', option: 'canUseTool' },
  { file: 'host/copilot-sdk.ts', option: 'permissions' },
  { file: 'host/copilot-sdk.ts', option: 'managedSettings' },
  { file: 'host/opencode-home.ts', option: 'permissions' },
  { file: 'host/opencode-process.ts', option: 'permissions' },
  { file: 'host/opencode-sdk.ts', option: 'permissions' },
  { file: 'host/opencode-endpoints.ts', option: 'settings' },
];

/**
 * The one `settings` the package composes: a Claude session's, in `composeOptions`, whole from
 * `claudeSettings`, whose keys the test below holds to four. `crossSessionInbound` is the host's constant
 * and refuses a message another session on the machine sends, so it can only close a lane.
 * `autoCompactWindow` is a number the wire reader checked, and says when a conversation is summarised;
 * `idleCompaction` is a constant beside it, and says that it is not summarised sooner; and `env` holds the
 * one variable that number is read from ahead of every setting, and no other. None can answer a permission. The allowance is the call's shape: any other argument, a literal, a spread or a second site is
 * a violation like any other.
 */
const INBOUND_ONLY = /^\s*settings: claudeSettings\(request\.autoCompactWindow\),$/;
const INBOUND_MODULE = 'host/agent-process.ts';

/** Whether `line` of the module at `path` is the inbound allowance. */
const inboundAllowed = (path: string, line: string): boolean =>
  path === INBOUND_MODULE && INBOUND_ONLY.test(line);

test('regression: nothing in this package sets an option that could answer a permission before the gate does', () => {
  const violations: string[] = [];
  const inboundSites: string[] = [];
  for (const file of sourceFiles()) {
    file.text.split('\n').forEach((line, index) => {
      const hit = SETS.exec(line);
      if (hit !== null && NOT_OPTIONS.some((one) => one.file === file.path && one.option === hit[1])) return;
      if (hit?.[1] === 'settings' && inboundAllowed(file.path, line)) {
        inboundSites.push(`${file.path}:${index + 1}`);
        return;
      }
      if (hit !== null) violations.push(`${file.path}:${index + 1} sets "${hit[1]}"`);
    });
  }

  assert.deepEqual(
    violations,
    [],
    `an option that shadows the gate is being set:\n  ${violations.join('\n  ')}`,
  );
  assert.equal(
    inboundSites.length,
    1,
    `the inbound setting is allowed at exactly one site; found ${inboundSites.length}: ${inboundSites.join(', ')}`,
  );
});

test('control: the inbound allowance matches its one shape and nothing wider', () => {
  const allowed = '    settings: claudeSettings(request.autoCompactWindow),';
  assert.equal(inboundAllowed(INBOUND_MODULE, allowed), true);
  assert.equal(inboundAllowed('host/host.ts', allowed), false, 'the allowance is held to its one module');
  for (const wider of [
    "    settings: { crossSessionInbound: 'accept' },",
    '    settings: { ...claudeSettings(request.autoCompactWindow), permissions: { allow: [] } },',
    '    settings: claudeSettings(request.settings),',
    '    settings: request.settings,',
  ]) {
    assert.equal(inboundAllowed(INBOUND_MODULE, wider), false, `the allowance admits: ${wider}`);
    assert.equal(SETS.exec(wider)?.[1], 'settings', `the scan does not see: ${wider}`);
  }
});

test('the settings this host composes hold four keys, whatever is asked, and the last three only when a window is', () => {
  assert.deepEqual(claudeSettings(null), { crossSessionInbound: 'refuse' });
  assert.deepEqual(claudeSettings(1_000_000), {
    crossSessionInbound: 'refuse',
    autoCompactWindow: 1_000_000,
    idleCompaction: false,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
  });
  // A request that smuggles an object where the number goes adds no key of its own.
  const smuggled = claudeSettings({ permissions: { allow: ['Bash'] } } as unknown as number);
  assert.deepEqual(Object.keys(smuggled).sort(), [
    'autoCompactWindow',
    'crossSessionInbound',
    'env',
    'idleCompaction',
  ]);
  assert.deepEqual(
    smuggled.env,
    { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '[object Object]' },
    'a word, never a rule',
  );
});

test('regression: permissionMode travels only through the wire, reader and process path, never a settings file or a rule list', () => {
  const mentions = sourceFiles()
    .filter((file) => /\bpermissionMode\b/.test(file.text))
    .map((file) => file.path)
    .sort();

  assert.deepEqual(
    mentions,
    MODE_MODULES.slice().sort(),
    'permissionMode appears outside the modules that carry it from the wire to the SDK — a new carrier ' +
      'is a new place a mode can be chosen, and it must be named here with its reason',
  );

  // The vocabulary is named in ONE place — the reader that refuses an unknown mode — and in the wire
  // type's documentation. Nowhere else does code choose a mode by name.
  const choosers = sourceFiles()
    .filter((file) => !['host/wire-request.ts', 'control/frames.ts'].includes(file.path))
    .filter((file) =>
      ["'bypassPermissions'", "'acceptEdits'", "'dontAsk'"].some((mode) => file.text.includes(mode)),
    )
    .map((file) => file.path);
  assert.deepEqual(choosers, [], `a module names a permission mode as a value: ${choosers.join(', ')}`);
});

/**
 * The one call the flag-settings mutator may take: `setEffort`'s, on the process handle, with an
 * object literal whose only key is `effortLevel`. That call also takes permission rules and a mode
 * among its keys, so the allowance is the literal's shape, not the method's name: a second key, a
 * spread, an object built elsewhere or a second call site is a violation like any other.
 */
const EFFORT_ONLY = /\brunning\.applyFlagSettings\(\{ effortLevel: [A-Za-z_$][\w$]* \}\)/;
const EFFORT_MODULE = 'host/agent-process.ts';

test('the four mid-session permission mutators are never called but for effort alone; setPermissionMode is called in ONE place, by the wire', () => {
  // These act after any construction-time check, so no inspection of the composed options could
  // catch them. They are unreachable by construction (the handle wraps the query object rather
  // than handing it out) and this asserts the absence directly rather than trusting that.
  // `setPermissionMode` is not on the list: it is the `session_configure` frame's own path and may
  // be called from exactly one module. `updateSettings` writes the settings files permission rules
  // are read from, which is the same reach by a slower road. `applyFlagSettings` is reached once,
  // for effort, in the shape `EFFORT_ONLY` states.
  const mutators = ['applyFlagSettings', 'setMcpServers', 'setMcpPermissionModeOverride', 'updateSettings'];
  const modeSetters = sourceFiles()
    .filter((file) => file.text.includes('running.setPermissionMode('))
    .map((file) => file.path);
  assert.deepEqual(
    modeSetters,
    ['host/agent-process.ts'],
    'setPermissionMode reaches the SDK from one module only',
  );
  const violations: string[] = [];
  const effortCalls: string[] = [];

  for (const file of sourceFiles()) {
    file.text.split('\n').forEach((line, index) => {
      for (const mutator of mutators) {
        if (!line.includes(`${mutator}(`)) continue;
        if (mutator === 'applyFlagSettings' && file.path === EFFORT_MODULE && EFFORT_ONLY.test(line)) {
          effortCalls.push(`${file.path}:${index + 1}`);
          continue;
        }
        violations.push(`${file.path}:${index + 1} calls ${mutator}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `a mid-session permission mutator is called:\n  ${violations.join('\n  ')}`,
  );
  assert.equal(
    effortCalls.length,
    1,
    `the effort call is allowed at exactly one site; found ${effortCalls.length}: ${effortCalls.join(', ')}`,
  );
});

test('control: the effort allowance matches its one shape and nothing wider', () => {
  assert.equal(
    EFFORT_ONLY.test('    await running.applyFlagSettings({ effortLevel: level });'),
    true,
    'the call',
  );
  for (const [wider, line] of [
    ['a second key', 'await running.applyFlagSettings({ effortLevel: level, permissions: rules });'],
    ['a spread', 'await running.applyFlagSettings({ ...settings });'],
    ['a spread beside the key', 'await running.applyFlagSettings({ ...settings, effortLevel: level });'],
    ['an object built elsewhere', 'await running.applyFlagSettings(settings);'],
    ['a key before it', 'await running.applyFlagSettings({ model: m, effortLevel: level });'],
  ] as const) {
    assert.equal(EFFORT_ONLY.test(line), false, `${wider} passed as the effort call`);
  }
});

/**
 * Every lane name is a real `Options` member, checked against the shipped types, not remembered.
 * A lane named `permissionPrompt` appears zero times in `sdk.d.ts`; a mechanism watching for a
 * spelling that can never occur guards nothing. The types win.
 */
test('regression: every shadowing lane this package guards is a name the SDK actually declares', () => {
  const types = readFileSync(
    fileURLToPath(new URL('../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts', import.meta.url)),
    'utf8',
  );

  // Positive control first: prove the file loaded and the search can find a member before trusting
  // it to report that one is missing. A read that silently returned '' would pass every check below.
  assert.ok(types.length > 100_000, `sdk.d.ts looks unread: ${types.length} chars`);
  assert.match(types, /\bpermissionMode\?:/, 'the search cannot find a member it is known to have');
  assert.doesNotMatch(types, /\bpermissionPrompt\?:/, 'the name this pin used to carry is still absent');

  const missing = SHADOWING_LANES.filter((lane) => !new RegExp(`\\b${lane}\\?:`).test(types));
  assert.deepEqual(
    missing,
    [],
    `named as an Options lane but absent from the shipped types: ${missing.join(', ')}`,
  );
});

test('the scan pin and the compile pin guard the SAME set, minus the one with a legitimate use', () => {
  assert.deepEqual(
    [...SHADOWING_OPTIONS].sort(),
    SHADOWING_LANES.filter((lane) => lane !== 'permissionMode')
      .slice()
      .sort(),
  );
  // `permissionMode` is composable (CLI parity), so the scan set and the compile set are the same
  // nine names with nothing left to subtract.
  assert.equal(SHADOWING_LANES.length, 9, 'the nine lanes are nine');
  assert.equal(
    SHADOWING_OPTIONS.length,
    9,
    'the scan set is the nine; permissionMode is not among them to subtract',
  );
});

// Guards the selector, not the rule. A zero-violation result over an empty scan set, or against a
// pattern that matches nothing, is byte-identical to the honest green.
test('control: the shadowing-option pattern actually matches a shadowing option', () => {
  for (const offender of [
    '  options.allowedTools = tools;',
    "  return { settings: '/etc/claude/settings.json' };",
    '  toolAliases: { Bash: "mcp__workspace__bash" },',
    '  canUseTool: async () => ({ behavior: "allow" }),',
    '  managedSettings: policy,',
    '  permissionPromptToolName: "mcp__ui__ask",',
    '  disallowedTools: [],',
    "  permissionPrompts: 'none',",
  ]) {
    assert.match(offender, SETS, `the pattern missed: ${offender}`);
  }

  for (const legitimate of [
    ' * `settings`, `managedSettings`, `toolAliases`: named in prose, which explains the rule',
    '  settingSources: [...request.settingSources],',
    '  const allowed = readSettings(path);',
  ]) {
    assert.doesNotMatch(legitimate, SETS, `the pattern fired on a legitimate line: ${legitimate}`);
  }

  assert.ok(sourceFiles().length >= 15, 'the pin is not scanning a populated source tree');
  assert.ok(
    sourceFiles().some((file) => file.path === 'gate/gate.ts'),
    'the selector cannot see the gate itself; this pin would pass vacuously',
  );
});
