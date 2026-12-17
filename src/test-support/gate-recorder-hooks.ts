/**
 * The load hook `gate-recorder.ts` registers: the built `gate/command.js` and `gate/shell.js` are loaded
 * with a few lines added at their end that rebind `parseCommand` and `classifyShellCommand` to a recording
 * wrapper. A function declaration is a live binding, so every module that imports either one calls the
 * wrapper, the classifier's own modules included.
 */
const REBIND = (name: string, method: string): string =>
  `\n;{ const recorder = globalThis[Symbol.for('periscope.gate-recorder')];\n` +
  `  if (recorder !== undefined) { const inner = ${name};\n` +
  `    ${name} = function ${name}(...args) { return recorder.${method}(inner, args); }; } }\n`;

const ADDED: ReadonlyArray<readonly [string, string]> = [
  ['/dist/gate/command.js', REBIND('parseCommand', 'parse')],
  ['/dist/gate/shell.js', REBIND('classifyShellCommand', 'classify')],
];

interface Loaded {
  readonly format?: string | null;
  readonly source?: string | ArrayBuffer | ArrayBufferView | null;
  readonly shortCircuit?: boolean;
}

type NextLoad = (url: string, context: object) => Promise<Loaded>;

export async function load(url: string, context: object, nextLoad: NextLoad): Promise<Loaded> {
  const loaded = await nextLoad(url, context);
  const added = ADDED.find(([suffix]) => url.endsWith(suffix));
  if (added === undefined || loaded.source === null || loaded.source === undefined) return loaded;
  const source =
    typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source as Uint8Array);
  return { ...loaded, source: `${source}${added[1]}` };
}
