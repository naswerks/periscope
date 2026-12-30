/**
 * A process tree as a test reads it, each process named by its id together with when it started.
 *
 * An id alone names a process only while that process lives: a system hands a dead process's number to a
 * later one, and Windows leaves a dead parent's number on what it started. A walk by parent id alone then
 * takes an older stranger for a child, and a check by id alone takes a later stranger for a process that
 * has ended. So here a process is a child only where it started no earlier than its parent, and it is still
 * running only while its id still names the same start.
 *
 * Windows states each process's start, and its table is read through PowerShell. Elsewhere an orphan is
 * given a new parent, so a walk by parent finds only what is under the root; the table read there states no
 * start, and a process is compared by its id.
 */
import { execFile } from 'node:child_process';

import { readProcessTable } from '../host/stdio-rpc.js';

/** One process of a table. */
export interface TableProcess {
  readonly pid: number;
  readonly ppid: number;
  /** When the process started, on the table's own clock; null where the table states none. */
  readonly started: number | null;
  /** The program's name, for a message a person reads; empty where the table states none. */
  readonly name: string;
}

/** Reads the whole process table once, and throws where it cannot: an unread table shows nothing ended. */
export type ReadTable = () => Promise<readonly TableProcess[]>;

/** One line per process: its id, its parent's, its start in ticks and its name, a `|` between them. */
const WINDOWS_TABLE =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CreationDate.Ticks)|$($_.Name)" }';

/**
 * The rows of the Windows table's text. A start left empty is none stated, a name keeps every character
 * after the third `|`, and a line with no id or no parent id is no row.
 */
export function parseWindowsTable(text: string): TableProcess[] {
  const rows: TableProcess[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid = '', ppid = '', started = '', ...name] = line.trim().split('|');
    if (!/^\d+$/.test(pid) || !/^\d+$/.test(ppid)) continue;
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      started: /^\d+$/.test(started) ? Number(started) : null,
      name: name.join('|'),
    });
  }
  return rows;
}

function readWindowsTable(): Promise<TableProcess[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TABLE],
      { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) reject(new Error(`the process table could not be read: ${error.message}`));
        else resolve(parseWindowsTable(stdout));
      },
    );
  });
}

/** The process table of this system, read now. */
export const readTable: ReadTable = async () => {
  const table =
    process.platform === 'win32'
      ? await readWindowsTable()
      : (await readProcessTable()).map(({ pid, ppid }) => ({ pid, ppid, started: null, name: '' }));
  // A table without the process that read it is no table, and every check made against it would pass.
  if (!table.some((row) => row.pid === process.pid)) {
    throw new Error('the process table read does not hold the process that read it');
  }
  return table;
};

/**
 * `root` and every process under it in `table`, each parent before its children; empty where the table
 * does not hold `root`. A process that started before the one it names as its parent is an older process's,
 * and neither it nor anything under it is entered.
 */
export function treeIn(root: number, table: readonly TableProcess[]): TableProcess[] {
  const first = table.find((row) => row.pid === root);
  if (first === undefined) return [];
  const children = new Map<number, TableProcess[]>();
  for (const row of table) {
    if (row.pid === row.ppid) continue;
    const siblings = children.get(row.ppid);
    if (siblings === undefined) children.set(row.ppid, [row]);
    else siblings.push(row);
  }
  const found = [first];
  const seen = new Set<number>([root]);
  const queue = [first];
  for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
    for (const child of children.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      if (child.started !== null && parent.started !== null && child.started < parent.started) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

/**
 * Those of `processes` that `table` still holds as the same process: the same id, and the same start where
 * both state one.
 */
export function stillRunningIn(
  processes: readonly TableProcess[],
  table: readonly TableProcess[],
): TableProcess[] {
  const held = new Map(table.map((row) => [row.pid, row] as const));
  return processes.filter((was) => {
    const row = held.get(was.pid);
    return row !== undefined && (was.started === null || row.started === null || row.started === was.started);
  });
}

/** `root` and every process under it, read now. Throws where the table does not hold `root`. */
export async function treeOf(root: number, read: ReadTable = readTable): Promise<TableProcess[]> {
  const tree = treeIn(root, await read());
  if (tree.length === 0) throw new Error(`process ${root} is not in the process table`);
  return tree;
}

/** The process `pid` names now, or null where the table holds none. */
export async function processOf(pid: number, read: ReadTable = readTable): Promise<TableProcess | null> {
  return (await read()).find((row) => row.pid === pid) ?? null;
}

/**
 * The process in `table` that started `child`, or null once it has ended: the holder of the parent's id
 * that started no later than `child` did. A later holder of that id started after it, and is nothing of
 * its.
 */
export function parentIn(child: TableProcess, table: readonly TableProcess[]): TableProcess | null {
  const held = table.find((row) => row.pid === child.ppid && row.pid !== child.pid);
  if (held === undefined) return null;
  if (held.started !== null && child.started !== null && held.started > child.started) return null;
  return held;
}

/** Those of `processes` still running, read now. */
export async function stillRunning(
  processes: readonly TableProcess[],
  read: ReadTable = readTable,
): Promise<TableProcess[]> {
  return stillRunningIn(processes, await read());
}

/**
 * Wait until every one of `processes` has ended, at most `ms`, and return those still running at the last
 * read: none, or what outlived the wait.
 */
export async function untilEnded(
  processes: readonly TableProcess[],
  ms: number,
  read: ReadTable = readTable,
): Promise<TableProcess[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const running = stillRunningIn(processes, await read());
    if (running.length === 0 || Date.now() >= deadline) return running;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * End each of `processes` that is still the process it was. One that has ended, or whose id is another
 * process's now, is left alone, and so is every one of them where the table cannot be read.
 */
export async function endStillRunning(
  processes: readonly TableProcess[],
  read: ReadTable = readTable,
): Promise<void> {
  for (const each of await stillRunning(processes, read).catch(() => [])) {
    try {
      process.kill(each.pid);
    } catch {
      // Ended between the read and the signal.
    }
  }
}

/** The processes in words: each id, with its program's name where the table stated one. */
export function describeProcesses(processes: readonly TableProcess[]): string {
  return processes
    .map((each) => (each.name === '' ? String(each.pid) : `${each.pid} ${each.name}`))
    .join(', ');
}
