/**
 * Pin: `MEMBER_FIRST_PROTOCOL` and `docs/protocol.md` say the same about every member newer than the
 * window's floor.
 *
 * The table is what a consumer reads to know which members a peer at the floor omits; the document marks
 * each such member "From vN" where it describes it. Each listed member must be marked with its version on a
 * line that names it, each such mark must name a listed member, every listed version must lie inside the
 * window and above its floor, and each listed member must be a member of the type the published schema
 * names it by.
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

test('docs/protocol.md marks every member the table lists, and the table lists every member it marks above the floor', () => {
  const document = readFileSync(at('docs/protocol.md'), 'utf8');
  assert.deepEqual(markProblems(document, MEMBER_FIRST_PROTOCOL, PROTOCOL_VERSION_MIN), []);
});

test('every listed member arrived inside the window, above its floor, on the type the published schema names', () => {
  const schemas = (
    JSON.parse(readFileSync(at('contracts/wire-schema.json'), 'utf8')) as {
      schemas: Record<string, { properties?: Record<string, unknown> }>;
    }
  ).schemas;
  for (const [key, version] of Object.entries(MEMBER_FIRST_PROTOCOL)) {
    assert.ok(
      version > PROTOCOL_VERSION_MIN && version <= PROTOCOL_VERSION,
      `${key}: ${version} is in the window, above its floor`,
    );
    const [type = '', member = ''] = key.split('.');
    const schema = schemas[`${type.charAt(0).toLowerCase()}${type.slice(1)}`];
    assert.ok(schema?.properties?.[member] !== undefined, `${key}: the published schema has the member`);
  }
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
