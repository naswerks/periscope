#!/usr/bin/env node
/**
 * The weekly mutation job's shards, computed from the tree: one Stryker run per shard, each on a runner of its own,
 * so the whole set finishes inside a job's limit.
 *
 *   node scripts/mutation-shards.mjs            prints `shards=<json>` for $GITHUB_OUTPUT
 *   node scripts/mutation-shards.mjs --list     prints one shard per line
 *
 * Every file in `stryker.config.json`'s `mutate` list longer than `LINES` is cut into ranges of about `LINES` lines,
 * and only at a top-level gap: a blank line followed by a line that starts a declaration or a doc comment at column
 * zero. Nothing Stryker mutates spans such a line, so the ranges hold every mutant of the file exactly once; a range
 * that cut through a construct would drop the mutants that cross it from every shard. The shorter files are packed
 * together up to the same size. A shard's `mutate` is the comma-separated list Stryker's `--mutate` takes.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LINES = 450;

const config = JSON.parse(readFileSync(new URL('../stryker.config.json', import.meta.url), 'utf8'));
const files = config.mutate;
if (!Array.isArray(files) || files.some((file) => typeof file !== 'string' || file.includes(':'))) {
  console.error('stryker.config.json: `mutate` must list whole files');
  process.exit(1);
}

/** The line numbers (1-based) of each top-level gap: a blank line followed by a declaration or doc comment at column 0. */
const gapsOf = (lines) => {
  const gaps = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (
      lines[i - 1] === '' &&
      /^(?:\/\*\*|\/\/ |function |async function |export |const |let |interface |type |class )/.test(lines[i])
    ) {
      gaps.push(i);
    }
  }
  return gaps;
};

const shards = [];
let pack = { files: [], lines: 0 };
const flush = () => {
  if (pack.files.length > 0) shards.push(pack.files.join(','));
  pack = { files: [], lines: 0 };
};

for (const file of files) {
  const lines = readFileSync(`${ROOT}/${file}`, 'utf8').split('\n');
  if (lines.length <= LINES) {
    if (pack.lines + lines.length > LINES) flush();
    pack.files.push(file);
    pack.lines += lines.length;
    continue;
  }
  const gaps = gapsOf(lines);
  let start = 1;
  while (lines.length - start + 1 > LINES * 1.5) {
    const target = start + LINES - 1;
    const cut = gaps
      .filter((gap) => gap > start)
      .reduce(
        (best, gap) => (Math.abs(gap - target) < Math.abs(best - target) ? gap : best),
        Number.POSITIVE_INFINITY,
      );
    if (!Number.isFinite(cut) || cut >= lines.length) break;
    shards.push(`${file}:${start}-${cut}`);
    start = cut + 1;
  }
  shards.push(`${file}:${start}-${lines.length}`);
}
flush();

const named = shards.map((mutate, index) => ({
  name: `shard-${String(index + 1).padStart(2, '0')}`,
  mutate,
}));
if (process.argv.includes('--list')) {
  for (const shard of named) console.log(`${shard.name}  ${shard.mutate}`);
} else {
  console.log(`shards=${JSON.stringify(named)}`);
}
