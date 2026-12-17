/**
 * Records the commands the gate's tests hand the shell classifier, for the published cases
 * (`contracts/gate-vectors/`, `src/pins/gate-vectors.test.ts`).
 *
 * Loaded before a test file with `--import`, it rebinds `parseCommand` and `classifyShellCommand` in the
 * built `gate/command.js` and `gate/shell.js` as they load (`gate-recorder-hooks.ts`), so nothing in the
 * package's own source changes. Each outermost call is recorded as the text and the reading it was read
 * under; a call made inside another, such as the parse a classification makes for itself, is not. A
 * classification of a parse this recorder did not see is counted, never guessed. When the process exits it
 * writes what it saw to a file of its own under `PERISCOPE_GATE_RECORD_DIR`.
 */
import { register } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.env['PERISCOPE_GATE_RECORD_DIR'];

type Inner = (...args: unknown[]) => unknown;

if (directory !== undefined && directory !== '') {
  const calls = new Map<string, { readonly command: string; readonly reading: string }>();
  const parsedBy = new WeakMap<object, { readonly command: string; readonly reading: string }>();
  let depth = 0;
  let unattributed = 0;

  const note = (command: string, reading: string): { command: string; reading: string } => {
    const call = { command, reading };
    calls.set(`${reading}\n${command}`, call);
    return call;
  };

  const inside = (inner: Inner, args: unknown[]): unknown => {
    depth += 1;
    try {
      return inner(...args);
    } finally {
      depth -= 1;
    }
  };

  (globalThis as Record<symbol, unknown>)[Symbol.for('periscope.gate-recorder')] = {
    parse(inner: Inner, args: unknown[]): unknown {
      const outermost = depth === 0;
      const parsed = inside(inner, args);
      const [command, reading] = args;
      if (outermost && typeof command === 'string' && typeof parsed === 'object' && parsed !== null) {
        parsedBy.set(parsed, note(command, typeof reading === 'string' ? reading : 'posix'));
      }
      return parsed;
    },
    classify(inner: Inner, args: unknown[]): unknown {
      if (depth === 0) {
        const [command, parsed] = args;
        // With no parse handed in, the classifier parses as a POSIX shell reads; a parse it is handed is
        // the outermost parse that made it, already recorded with its reading.
        if (parsed === undefined && typeof command === 'string') note(command, 'posix');
        else if (typeof parsed !== 'object' || parsed === null || !parsedBy.has(parsed)) unattributed += 1;
      }
      return inside(inner, args);
    },
  };

  process.on('exit', () => {
    // The test runner names each test file's own process a child; the runner itself, which runs no test,
    // writes nothing.
    if (process.env['NODE_TEST_CONTEXT'] === undefined) return;
    const file = process.argv.find((argument) => argument.endsWith('.test.js')) ?? null;
    if (file === null) return;
    writeFileSync(
      join(directory, `${process.pid}.json`),
      JSON.stringify({ file, calls: [...calls.values()], unattributed }),
    );
  });

  register('./gate-recorder-hooks.js', import.meta.url);
}
