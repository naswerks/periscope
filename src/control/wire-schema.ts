/**
 * The wire's contract as data, for a consumer written in another language: the codec's schemas rendered
 * as JSON Schema on the input side (what `decode` accepts), the body dispatch `checkBody` reads, and
 * every check the schemas cannot carry. Published as `contracts/wire-schema.json` and rendered again by
 * `src/pins/wire-schema.test.ts`, so the file is the codec's own and never a second source.
 *
 * The render is refused while the codec's checks and its list disagree: a listed check no mark names, a
 * mark no list names, or a custom schema check no mark names. A check made in plain code with no mark is
 * the one shape this cannot see, which is why each one the codec has is marked where it is made.
 */
import { z } from 'zod';
import type { BodyDispatchRow } from './codec.js';
import { BODY_DISPATCH, UNCARRIED_CHECKS, WIRE_SCHEMAS, uncarriedCheckOf } from './codec.js';
import { PROTOCOL_VERSION } from './frames.js';

/** What a render reads. Each defaults to the codec's own; a test hands in its own to prove the refusals. */
export interface WireSchemaInputs {
  readonly schemas: Readonly<Record<string, z.ZodType>>;
  readonly dispatch: readonly BodyDispatchRow[];
  readonly checks: Readonly<Record<string, string>>;
}

export interface WireSchemaRender {
  /** The file: the envelope with every key sorted, indented by two spaces, ending in one newline. */
  readonly text: string;
  /** Each disagreement between the checks the codec makes and its list. The export fails while any stands. */
  readonly problems: readonly string[];
}

/** How a check is marked in the codec's source: `uncarried('<id>', …)`. */
const MARK = /uncarried\(\s*'([a-z0-9-]+)'/g;

/** The keys whose children are names rather than keywords. */
const NAME_MAPS: ReadonlySet<string> = new Set(['properties', '$defs', 'patternProperties']);

/**
 * Render the wire schema. `source` is the text of `src/control/codec.ts`, where each check its schemas
 * cannot carry is marked; the caller reads it, because this directory reads no file.
 */
export function renderWireSchema(source: string, inputs: Partial<WireSchemaInputs> = {}): WireSchemaRender {
  const schemas = inputs.schemas ?? WIRE_SCHEMAS;
  const dispatch = inputs.dispatch ?? BODY_DISPATCH;
  const checks = inputs.checks ?? UNCARRIED_CHECKS;
  const problems = new Set<string>();

  const marked = new Set([...source.matchAll(MARK)].map((match) => match[1] as string));
  for (const id of Object.keys(checks)) {
    if (!marked.has(id)) problems.add(`${id}: listed, and no check in the codec is marked with it`);
  }
  for (const id of marked) {
    if (!(id in checks)) problems.add(`${id}: marked in the codec, and not listed`);
  }

  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(schemas)) registry.add(schema, { id });
  const rendered = z.toJSONSchema(registry, {
    io: 'input',
    override: (context) => {
      const def = (context.zodSchema as unknown as { _zod: { def: { checks?: readonly object[] } } })._zod
        .def;
      for (const check of def.checks ?? []) {
        const kind = (check as { _zod?: { def?: { check?: string } } })._zod?.def?.check;
        if (kind !== 'custom' || uncarriedCheckOf(check) !== null) continue;
        const where = context.path.length === 0 ? 'a schema root' : context.path.join('.');
        problems.add(`a custom check at ${where} is marked with no id: mark it with uncarried() and list it`);
      }
    },
  }) as { schemas: Record<string, unknown> };

  const envelope = {
    protocolVersion: PROTOCOL_VERSION,
    schemas: rendered.schemas,
    dispatch,
    checks: Object.entries(checks)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, what]) => ({ id, checks: what })),
  };
  return { text: `${JSON.stringify(sortedKeys(envelope), null, 2)}\n`, problems: [...problems] };
}

/** Every keyword the schemas use: each key of each schema object, but the names under a map of names. */
export function schemaKeywords(schemas: Readonly<Record<string, unknown>>): Set<string> {
  const keywords = new Set<string>();
  const walk = (node: unknown, names: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node as unknown[]) walk(item, false);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (!names) keywords.add(key);
      walk(value, !names && NAME_MAPS.has(key));
    }
  };
  for (const schema of Object.values(schemas)) walk(schema, false);
  return keywords;
}

/** A copy of `value` with every object's keys in code-unit order; arrays keep theirs. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return (value as unknown[]).map(sortedKeys);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, inner]) => [key, sortedKeys(inner)]));
}
