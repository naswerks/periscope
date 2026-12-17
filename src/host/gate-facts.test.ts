/**
 * What each runtime's gate holds is stated once, beside the gate: its gate option reads `rewritesInput`, and
 * its hello entry carries `rewritesInput` and `setterTiming` from the same symbol. Each entry is read here,
 * listed available and unavailable, against that symbol, so a hello cannot say one thing while the gate does
 * another.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { AgentGateFacts, HostAgentEntry } from '../control/frames.js';
import { SETTER_TIMINGS } from '../control/frames.js';
import { CLAUDE_GATE_FACTS } from '../gate/gate.js';
import { claudeAgentEntry } from './claude-runtime.js';
import { CODEX_GATE_FACTS } from './codex-gate.js';
import { availableCodexEntry, unavailableCodexEntry } from './codex-runtime.js';
import { COPILOT_GATE_FACTS } from './copilot-gate.js';
import { availableCopilotEntry, unavailableCopilotEntry } from './copilot-runtime.js';
import { OPENCODE_GATE_FACTS } from './opencode-gate.js';
import { availableOpencodeEntry, unavailableOpencodeEntry } from './opencode-runtime.js';
import { PI_GATE_FACTS } from './pi-gate.js';
import { availablePiEntry, unavailablePiEntry } from './pi-runtime.js';
import { QWEN_GATE_FACTS } from './qwen-gate.js';
import { availableQwenEntry, unavailableQwenEntry } from './qwen-runtime.js';

const ADAPTERS: readonly (readonly [string, AgentGateFacts, readonly HostAgentEntry[]])[] = [
  [
    'claude',
    CLAUDE_GATE_FACTS,
    [claudeAgentEntry({ claudeCodeVersion: '2.1.0', sdkVersion: '0.3.0', models: [] })],
  ],
  [
    'codex',
    CODEX_GATE_FACTS,
    [availableCodexEntry('0.1.0', []), unavailableCodexEntry('0.1.0', 'not on the path')],
  ],
  ['copilot', COPILOT_GATE_FACTS, [availableCopilotEntry(), unavailableCopilotEntry('not installed')]],
  ['opencode', OPENCODE_GATE_FACTS, [availableOpencodeEntry(), unavailableOpencodeEntry('not installed')]],
  ['pi', PI_GATE_FACTS, [availablePiEntry('1.0.0'), unavailablePiEntry('1.0.0', 'not on the path')]],
  [
    'qwen-code',
    QWEN_GATE_FACTS,
    [availableQwenEntry('1.0.0'), unavailableQwenEntry('1.0.0', 'not on the path')],
  ],
];

for (const [runtime, facts, entries] of ADAPTERS) {
  test(`${runtime}: the hello's entry states what its gate holds, available or not`, () => {
    for (const entry of entries) {
      assert.equal(entry.runtime, runtime, 'the entry is the runtime it names');
      assert.equal(entry.rewritesInput, facts.rewritesInput, `${runtime}: rewritesInput`);
      assert.equal(entry.setterTiming, facts.setterTiming, `${runtime}: setterTiming`);
      assert.ok(
        (SETTER_TIMINGS as readonly string[]).includes(entry.setterTiming ?? ''),
        'a declared timing',
      );
    }
  });
}

test("the facts are the adapters' own words: Claude and pi run a rewritten input; Claude and Codex apply a setter at the next turn", () => {
  assert.deepEqual(
    Object.fromEntries(
      ADAPTERS.map(([runtime, facts]) => [runtime, [facts.rewritesInput, facts.setterTiming]]),
    ),
    {
      claude: [true, 'next-turn'],
      codex: [false, 'next-turn'],
      copilot: [false, 'now'],
      opencode: [false, 'now'],
      pi: [true, 'now'],
      'qwen-code': [false, 'now'],
    },
  );
});
