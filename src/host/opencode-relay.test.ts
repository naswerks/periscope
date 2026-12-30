/**
 * The relay's close over a stand-in child. What the host process started is ended while the process is
 * still there to root the walk; where it could not be found, the process's whole tree is ended before the
 * process is asked to exit, since a process that exits by itself leaves what it started under nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { FakeChild } from '../test-support/fake-child.js';
import { fakeChild, spawnerFor } from '../test-support/fake-child.js';
import type { OpencodeConnection } from './opencode-relay.js';
import { connectOpencodeHost } from './opencode-relay.js';

interface Connected {
  readonly child: FakeChild;
  /** The walk and each tree ended, in order, each tree with whether the child's stdin had ended by then. */
  readonly steps: string[];
  readonly connection: OpencodeConnection;
}

/** A host process that answers its open, with the walk answering `walked` or failing with it. */
async function connected(walked: boolean | Error): Promise<Connected> {
  const child = fakeChild();
  const steps: string[] = [];
  child.onLine((message) => {
    if (message['method'] === 'open') {
      child.send({ jsonrpc: '2.0', id: message['id'] ?? null, result: {} });
    }
  });
  const connection = await connectOpencodeHost({
    cwd: '/work',
    env: {},
    install: '/sdk',
    database: '/home/opencode.db',
    configDirectory: '/home/config',
    config: '{}',
    openDeadlineMs: 5_000,
    onEvent: () => undefined,
    onStreamEnd: () => undefined,
    onExit: () => undefined,
    spawn: spawnerFor(child),
    closeGraceMs: 200,
    killDescendants: (pid) => {
      steps.push(`walk ${pid}`);
      return walked instanceof Error ? Promise.reject(walked) : Promise.resolve(walked);
    },
    killTree: (pid) => {
      steps.push(`tree ${pid}, stdin ${child.stdinEnded ? 'ended' : 'open'}`);
      return Promise.resolve();
    },
  });
  assert.ok(connection.ok, connection.ok ? '' : connection.refusal.detail);
  return { child, steps, connection: connection.value };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('where what the host process started could not be found, its whole tree is ended before it is asked to exit', async () => {
  const { child, steps, connection } = await connected(false);
  const closing = connection.close();
  await until(() => child.stdinEnded, "the end of the child's stdin");
  assert.deepEqual(steps.slice(0, 2), ['walk 4242', 'tree 4242, stdin open']);
  child.exit(0);
  await closing;
});

test('a walk that fails is a walk that was not made: the whole tree is ended first, the same way', async () => {
  const { child, steps, connection } = await connected(new Error('the walk failed'));
  const closing = connection.close();
  await until(() => child.stdinEnded, "the end of the child's stdin");
  assert.deepEqual(steps.slice(0, 2), ['walk 4242', 'tree 4242, stdin open']);
  child.exit(0);
  await closing;
});

test('control: where the walk was made, the process is asked to exit with no tree ended first', async () => {
  const { child, steps, connection } = await connected(true);
  const closing = connection.close();
  await until(() => child.stdinEnded, "the end of the child's stdin");
  assert.deepEqual(steps, ['walk 4242']);
  child.exit(0);
  await closing;
  // A tree ended after that is the transport's own close, which signals the child's group elsewhere than
  // Windows once its stdin has ended.
  assert.ok(
    steps.slice(1).every((step) => step === 'tree 4242, stdin ended'),
    steps.join(' | '),
  );
});

test('a process that has already exited is not walked: nothing is under an id that names it no longer', async () => {
  const { child, steps, connection } = await connected(false);
  child.exit(0);
  await connection.exited;
  await connection.close();
  assert.ok(!steps.includes('walk 4242'), steps.join(' | '));
});
