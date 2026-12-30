/**
 * The process tree a test reads, over fixed tables and once over the real one: the walk that leaves an older
 * process out, the comparison that tells a process from a later holder of its number, the lines of the
 * Windows table, and the read that refuses to stand in for a table it could not read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

import type { TableProcess } from './process-tree.js';
import {
  describeProcesses,
  endStillRunning,
  parentIn,
  parseWindowsTable,
  processOf,
  stillRunning,
  stillRunningIn,
  treeIn,
  treeOf,
  untilEnded,
} from './process-tree.js';

// Ids no real process can hold: odd, where Windows ids are multiples of four, and above the highest id
// Linux allows.
const HOST = 5_000_001;
const SHELL = 5_000_003;
const COMMAND = 5_000_005;
const OLDER = 5_000_007;
const OLDER_CHILD = 5_000_009;
const ELSEWHERE = 5_000_011;

const row = (pid: number, ppid: number, started: number | null, name = ''): TableProcess => ({
  pid,
  ppid,
  started,
  name,
});

// The host runs a shell and the shell a command. OLDER started before the host and names the host's number
// as its parent: the number was its own parent's once, and it runs a process of its own.
const TABLE: readonly TableProcess[] = [
  row(HOST, 1, 5_000, 'node.exe'),
  row(SHELL, HOST, 6_000, 'powershell.exe'),
  row(COMMAND, SHELL, 7_000, 'ping.exe'),
  row(OLDER, HOST, 1_000, 'service.exe'),
  row(OLDER_CHILD, OLDER, 2_000, 'worker.exe'),
  row(ELSEWHERE, 1, 3_000, 'other.exe'),
];

const pids = (processes: readonly TableProcess[]): number[] => processes.map((each) => each.pid);

test('a tree is its root and everything under it, each parent before its children', () => {
  assert.deepEqual(pids(treeIn(SHELL, TABLE)), [SHELL, COMMAND]);
  assert.deepEqual(pids(treeIn(ELSEWHERE, TABLE)), [ELSEWHERE]);
  assert.deepEqual(treeIn(5_000_999, TABLE), [], 'a root the table does not hold has no tree');
});

test('a process that started before the one it names as its parent is left out of the tree, with what is under it', () => {
  assert.deepEqual(pids(treeIn(HOST, TABLE)), [HOST, SHELL, COMMAND]);
});

test('control: with no start stated the older process is taken for a child, so the start is what tells them apart', () => {
  const unstated = TABLE.map((each) => ({ ...each, started: null }));
  assert.deepEqual(pids(treeIn(HOST, unstated)), [HOST, SHELL, OLDER, COMMAND, OLDER_CHILD]);
});

test('a process that is its own parent is never entered as its own child', () => {
  assert.deepEqual(pids(treeIn(HOST, [...TABLE, row(HOST, HOST, 5_000)])), [HOST, SHELL, COMMAND]);
});

test('a process is still running only while its id names the same start: an id handed to a later process reads as ended', () => {
  const tree = treeIn(HOST, TABLE);
  const later = [row(HOST, 1, 5_000), row(SHELL, ELSEWHERE, 9_000, 'stranger.exe'), row(ELSEWHERE, 1, 3_000)];
  assert.deepEqual(pids(stillRunningIn(tree, later)), [HOST]);
});

test('control: a process the table still holds with its start reads as running, and one with no start stated is compared by its id', () => {
  assert.deepEqual(pids(stillRunningIn(treeIn(HOST, TABLE), TABLE)), [HOST, SHELL, COMMAND]);
  assert.deepEqual(pids(stillRunningIn([row(SHELL, HOST, null)], [row(SHELL, ELSEWHERE, 9_000)])), [SHELL]);
  assert.deepEqual(pids(stillRunningIn([row(SHELL, HOST, 6_000)], [row(SHELL, ELSEWHERE, null)])), [SHELL]);
  assert.deepEqual(stillRunningIn(treeIn(HOST, TABLE), []), []);
});

test("a process's parent is the holder of the parent's id that started no later than it; a later holder of that id is not its parent", () => {
  const command = row(COMMAND, SHELL, 7_000, 'ping.exe');
  assert.equal(parentIn(command, TABLE)?.pid, SHELL);
  // The shell has ended and its id is another process's now, started after the command.
  const later = [row(HOST, 1, 5_000), row(SHELL, ELSEWHERE, 9_000, 'stranger.exe'), command];
  assert.equal(parentIn(command, later), null);
  assert.equal(parentIn(command, [command]), null, 'no process holds the id');
  // Control: where a start is not stated, the holder of the id is taken for the parent.
  assert.equal(parentIn(row(COMMAND, SHELL, null), later)?.pid, SHELL);
  assert.equal(parentIn(row(HOST, HOST, 5_000), TABLE), null, 'a process is never its own parent');
});

test('the process an id names is read from the table, and an id no process holds names none', async () => {
  const read = (): Promise<readonly TableProcess[]> => Promise.resolve(TABLE);
  assert.deepEqual(await processOf(SHELL, read), row(SHELL, HOST, 6_000, 'powershell.exe'));
  assert.equal(await processOf(5_000_999, read), null);
});

test("ending what is still running signals nothing that has ended or whose id is another process's now, and nothing where the table cannot be read", async () => {
  // Every id here is one no real process holds, so a signal sent to any of them would throw and be swallowed;
  // what is asserted is that the calls resolve, whatever the table says.
  await endStillRunning(treeIn(HOST, TABLE), () => Promise.resolve([]));
  await endStillRunning(treeIn(HOST, TABLE), () => Promise.resolve(TABLE));
  await endStillRunning(treeIn(HOST, TABLE), () => Promise.reject(new Error('no table')));
});

test("the Windows table's lines are read: a start left empty is none stated, a name is kept whole, and a line that is no row is left out", () => {
  // Starts as the table prints them, in ticks: the later of two is still the later once read as a number.
  const boot = '638700000000000000';
  const earlier = '638712345678900000';
  const later = '638712345678912345';
  const text = [
    '0|0||System Idle Process',
    `4|0|${boot}|System`,
    `7428|972|${earlier}|powershell.exe`,
    `7504|7428|${later}|a|b.exe`,
    '',
    'Get-CimInstance : access denied',
    `|12|${earlier}|no id.exe`,
    `16||${earlier}|no parent.exe`,
  ].join('\r\n');
  const rows = parseWindowsTable(text);
  assert.deepEqual(rows, [
    row(0, 0, null, 'System Idle Process'),
    row(4, 0, Number(boot), 'System'),
    row(7428, 972, Number(earlier), 'powershell.exe'),
    row(7504, 7428, Number(later), 'a|b.exe'),
  ]);
  assert.ok(Number(later) > Number(earlier) && Number(earlier) > Number(boot));
  assert.deepEqual(pids(treeIn(7428, rows)), [7428, 7504]);
});

test('the wait returns at once when everything has ended, and what is still running once its time is up', async () => {
  const tree = treeIn(HOST, TABLE);
  let reads = 0;
  const ended = await untilEnded(tree, 60_000, () => {
    reads += 1;
    return Promise.resolve(reads < 3 ? TABLE : [row(ELSEWHERE, 1, 3_000)]);
  });
  assert.deepEqual(ended, []);
  assert.equal(reads, 3, 'the table was read until it held none of them');
  assert.deepEqual(pids(await untilEnded(tree, 0, () => Promise.resolve(TABLE))), [HOST, SHELL, COMMAND]);
});

test('a table that cannot be read is an error, never an empty tree or a tree that has ended', async () => {
  const unread = (): Promise<never> => Promise.reject(new Error('no table'));
  await assert.rejects(treeOf(HOST, unread), /no table/);
  await assert.rejects(stillRunning(treeIn(HOST, TABLE), unread), /no table/);
  await assert.rejects(untilEnded(treeIn(HOST, TABLE), 0, unread), /no table/);
  await assert.rejects(
    treeOf(5_000_999, () => Promise.resolve(TABLE)),
    /5000999 is not in the process table/,
  );
});

test('the processes are named in words: each id, with its name where one is stated', () => {
  assert.equal(describeProcesses(treeIn(SHELL, TABLE)), `${SHELL} powershell.exe, ${COMMAND} ping.exe`);
  assert.equal(describeProcesses([row(SHELL, HOST, null)]), String(SHELL));
  assert.equal(describeProcesses([]), '');
});

test('the real table holds a process this one started under it, reads it as running, and as ended once it is killed', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 120000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    assert.ok(child.pid !== undefined);
    const started = (await treeOf(process.pid)).filter((each) => each.pid === child.pid);
    assert.equal(started.length, 1, 'control: the process just started is under this one in the table');
    assert.deepEqual(pids(await stillRunning(started)), [child.pid]);
    assert.equal((await processOf(child.pid))?.ppid, process.pid);
    await endStillRunning(started);
    assert.deepEqual(await untilEnded(started, 30_000), []);
  } finally {
    child.kill('SIGKILL');
  }
});
