/**
 * Pin: `MEMBER_FIRST_PROTOCOL` and `docs/protocol.md` say the same about every member newer than the
 * window's floor.
 *
 * The table is what a consumer reads to know which members a peer at the floor omits; the document marks
 * each such member "From vN" where it describes it. Each listed member must be marked with its version on a
 * line that names it, each such mark must name a listed member, every listed version must lie inside the
 * window and above its floor, and each listed member must be a member of its type in the published schema.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MEMBER_FIRST_PROTOCOL, PROTOCOL_VERSION, PROTOCOL_VERSION_MIN } from '../control/frames.js';

const at = (relative: string): string => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

/** Where the table and the document disagree, each disagreement once. */
export function markProblems(
  document: string,
  table: Readonly<Record<string, number>>,
  floor: number,
): string[] {
  const problems: string[] = [];
  const lines = document.split('\n');
  const marked = (line: string, version: number): boolean =>
    new RegExp(`\\bfrom v${version}\\b`, 'i').test(line);
  for (const [key, version] of Object.entries(table)) {
    const member = key.slice(key.indexOf('.') + 1);
    if (!lines.some((line) => line.includes(`\`${member}\``) && marked(line, version))) {
      problems.push(`${key}: no line names it with "From v${version}"`);
    }
  }
  for (const line of lines) {
    for (const match of line.matchAll(/\bfrom v(\d+)\b/gi)) {
      const version = Number(match[1]);
      if (version <= floor) continue;
      const named = Object.entries(table).filter(
        ([key, listed]) => listed === version && line.includes(`\`${key.slice(key.indexOf('.') + 1)}\``),
      );
      if (named.length === 0) problems.push(`"${match[0]}" names no member the table lists: ${line.trim()}`);
    }
  }
  return problems;
}

type Shape = Readonly<Record<string, unknown>> & { readonly properties?: Readonly<Record<string, unknown>> };

/**
 * Where the published schema describes a type it does not name: the schema that carries it, and the path of
 * members from there. A type absent here is one the schema names, by its own name with a small first letter.
 */
const CARRIED_IN: Readonly<Record<string, readonly [schema: string, path: readonly string[]]>> = {
  AgentTextItem: ['item.agent_text', []],
  SessionNewRequest: ['frame', ['payload:session_new', 'request']],
  SettledTaskEntry: ['fact.tasks', ['settled']],
};

/** The object shapes a schema node allows: itself, each branch of a union, and the entries of a list. */
function shapesOf(node: unknown): Shape[] {
  if (typeof node !== 'object' || node === null) return [];
  const { anyOf, oneOf, items } = node as Record<string, unknown>;
  const inner = [...((anyOf as unknown[]) ?? []), ...((oneOf as unknown[]) ?? []), items].flatMap(shapesOf);
  return 'properties' in node ? [node as Shape, ...inner] : inner;
}

/** The members the published schema gives a type; empty when it describes no such type. */
export function publishedMembers(schemas: Readonly<Record<string, unknown>>, type: string): Set<string> {
  const [name, path] = CARRIED_IN[type] ?? [`${type.charAt(0).toLowerCase()}${type.slice(1)}`, []];
  let shapes = shapesOf(schemas[name]);
  for (const step of path) {
    const [member = '', kind] = step.split(':');
    shapes = shapes.flatMap((shape) => shapesOf(shape.properties?.[member]));
    if (kind === undefined) continue;
    shapes = shapes.filter((shape) => (shape.properties?.['kind'] as { const?: unknown })?.const === kind);
  }
  return new Set(shapes.flatMap((shape) => Object.keys(shape.properties ?? {})));
}

test('docs/protocol.md marks every member the table lists, and the table lists every member it marks above the floor', () => {
  const document = readFileSync(at('docs/protocol.md'), 'utf8');
  assert.deepEqual(markProblems(document, MEMBER_FIRST_PROTOCOL, PROTOCOL_VERSION_MIN), []);
});

test('every listed member arrived inside the window, above its floor, on its type in the published schema', () => {
  const schemas = (
    JSON.parse(readFileSync(at('contracts/wire-schema.json'), 'utf8')) as {
      schemas: Record<string, unknown>;
    }
  ).schemas;
  for (const [key, version] of Object.entries(MEMBER_FIRST_PROTOCOL)) {
    assert.ok(
      version > PROTOCOL_VERSION_MIN && version <= PROTOCOL_VERSION,
      `${key}: ${version} is in the window, above its floor`,
    );
    const [type = '', member = ''] = key.split('.');
    assert.ok(publishedMembers(schemas, type).has(member), `${key}: the published schema has the member`);
  }
});

test('control: a type the schema carries inline is read where it is carried, and nowhere else', () => {
  const { schemas } = JSON.parse(readFileSync(at('contracts/wire-schema.json'), 'utf8')) as {
    schemas: Record<string, unknown>;
  };
  assert.ok(publishedMembers(schemas, 'SessionNewRequest').has('permissionMode'));
  assert.ok(!publishedMembers(schemas, 'SessionNewRequest').has('workspaceKey'), 'a member of the payload');
  assert.ok(publishedMembers(schemas, 'SettledTaskEntry').has('status'));
  assert.ok(!publishedMembers(schemas, 'SettledTaskEntry').has('running'), 'a member of the fact');
  assert.equal(publishedMembers(schemas, 'NoSuchType').size, 0);
});

test('control: a mark on a member the table does not list, and a listed member left unmarked, are each named', () => {
  const document = 'From v21, `aMemberNobodyListed` on a hello.\n';
  assert.deepEqual(markProblems(document, { 'HostAgentEntry.rewritesInput': 21 }, 20), [
    'HostAgentEntry.rewritesInput: no line names it with "From v21"',
    '"From v21" names no member the table lists: From v21, `aMemberNobodyListed` on a hello.',
  ]);
  assert.deepEqual(
    markProblems('From v20, `parentId` on an item.\n', {}, 20),
    [],
    'a mark at the floor is history',
  );
});
