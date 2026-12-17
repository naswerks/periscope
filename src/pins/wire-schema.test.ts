/**
 * Pin: `contracts/wire-schema.json` is the codec's own schema, rendered again on every run.
 *
 * The file is what a consumer in another language reads in place of `codec.ts`: the frame as `decode`
 * reads it, each body schema by name, the dispatch `checkBody` reads, and the checks no schema carries.
 * So it is compared with a fresh render, the keywords it uses are the ones `CONTRIBUTING.md` lists (a zod
 * upgrade that renders differently is then a contract change somebody reads), and every vector the codec
 * decodes is validated against it by a validator that is not zod.
 *
 * Accepting a change is `npm run contracts:update`, which sets `PERISCOPE_UPDATE_CONTRACTS=1` and makes
 * this file rewrite the schema before it checks it.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { renderWireSchema, schemaKeywords } from '../control/wire-schema.js';
import { decode } from '../control/codec.js';

const at = (relative: string): string => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

const SCHEMA = at('contracts/wire-schema.json');
const VECTORS = at('contracts/wire-vectors');
const UPDATE = process.env['PERISCOPE_UPDATE_CONTRACTS'] === '1';
const codecSource = (): string => readFileSync(at('src/control/codec.ts'), 'utf8');

interface Envelope {
  readonly schemas: Record<string, Record<string, unknown>>;
}

/** The keywords `CONTRIBUTING.md` lists: the backticked words of the paragraph that opens with its sentence. */
function listedKeywords(): Set<string> {
  const text = readFileSync(at('CONTRIBUTING.md'), 'utf8');
  const start = text.indexOf('The keywords the schema uses, and no others:');
  assert.ok(start >= 0, 'CONTRIBUTING.md lists the schema keywords');
  const paragraph = text.slice(start, text.indexOf('\n\n', start));
  return new Set([...paragraph.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string));
}

/** A validator for the published frame schema, every named schema added under its name. */
function frameValidator(envelope: Envelope): (value: unknown) => { valid: boolean; errors: string } {
  const ajv = new Ajv2020({ strict: true, allErrors: false });
  for (const [id, schema] of Object.entries(envelope.schemas)) {
    const { $schema: _dialect, ...rest } = schema;
    ajv.addSchema(rest, id);
  }
  const validate = ajv.getSchema('frame');
  assert.ok(validate !== undefined, 'the published schema names the frame');
  return (value) => ({ valid: validate(value) === true, errors: JSON.stringify(validate.errors ?? []) });
}

interface Vector {
  readonly name: string;
  readonly expect: { readonly decode?: string; readonly encode?: string };
  readonly wire: string;
}

const vectors = (): Vector[] =>
  readdirSync(VECTORS)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(`${VECTORS}/${name}`, 'utf8')) as Vector);

test("the published wire schema is the codec's own, rendered again", () => {
  const { text, problems } = renderWireSchema(codecSource());
  assert.deepEqual(problems, [], `the codec's checks and its list disagree:\n${problems.join('\n')}`);
  if (UPDATE) {
    writeFileSync(SCHEMA, text);
    process.stdout.write('wire schema: rewrote contracts/wire-schema.json\n');
  }
  assert.equal(
    readFileSync(SCHEMA, 'utf8'),
    text,
    'contracts/wire-schema.json differs from the codec; run npm run contracts:update and read the diff',
  );
});

test('the schema uses exactly the keywords CONTRIBUTING.md lists', () => {
  const envelope = JSON.parse(readFileSync(SCHEMA, 'utf8')) as Envelope;
  const used = schemaKeywords(envelope.schemas);
  const listed = listedKeywords();
  assert.deepEqual(
    [...used].filter((keyword) => !listed.has(keyword)).sort(),
    [],
    'a keyword the schema uses is not listed: list it in CONTRIBUTING.md § Contracts, which a consumer reads',
  );
  assert.deepEqual(
    [...listed].filter((keyword) => !used.has(keyword)).sort(),
    [],
    'a listed keyword is no longer used: the render changed, so the list does',
  );
});

test('every vector the codec decodes validates against the published frame schema', () => {
  const validate = frameValidator(JSON.parse(readFileSync(SCHEMA, 'utf8')) as Envelope);
  const decoded = vectors().filter((vector) => vector.expect.decode === 'ok');
  assert.ok(decoded.length > 100, `the vectors are read: ${decoded.length}`);
  for (const vector of decoded) {
    const { valid, errors } = validate(JSON.parse(vector.wire));
    assert.ok(valid, `${vector.name} decodes and does not validate: ${errors}`);
  }
});

test('control: a frame past one of its bounds neither decodes nor validates', () => {
  const validate = frameValidator(JSON.parse(readFileSync(SCHEMA, 'utf8')) as Envelope);
  const vector = vectors().find(
    (one) => one.expect.decode === 'ok' && one.wire.startsWith('{"frame":"session"'),
  );
  assert.ok(vector !== undefined, 'a session frame that decodes');
  const frame = JSON.parse(vector.wire) as Record<string, unknown>;
  assert.ok(validate(frame).valid, 'it validates as it stands');
  const emptied = { ...frame, sessionId: '' };
  assert.equal(decode(JSON.stringify(emptied)).ok, false, 'the codec refuses an empty sessionId');
  assert.equal(validate(emptied).valid, false, 'and so does the schema: its bounds are read');
});

test('control: a custom check no mark names refuses the export, by where it is', () => {
  const planted = z.looseObject({ word: z.string().refine((value) => value.length > 0) });
  const { problems } = renderWireSchema('', { schemas: { planted }, dispatch: [], checks: {} });
  assert.deepEqual(problems, [
    'a custom check at properties.word is marked with no id: mark it with uncarried() and list it',
  ]);
});

test('control: a listed check the codec no longer marks refuses the export, by its id', () => {
  const source = codecSource().replace("uncarried('frame-json', ", '(');
  const { problems } = renderWireSchema(source);
  assert.deepEqual(problems, ['frame-json: listed, and no check in the codec is marked with it']);
});

test('control: a keyword the list does not name is found in a render', () => {
  const used = schemaKeywords({ planted: z.toJSONSchema(z.string().regex(/^a/), { io: 'input' }) });
  assert.ok(used.has('pattern'), 'the walk reads the keyword');
  assert.ok(!listedKeywords().has('pattern'), 'and the list does not name it, so the pin above would');
});
