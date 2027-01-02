/**
 * go-to-k/cdkd#10004: one Ctrl-C at a command with no SIGINT listener of its own leaves no lock.
 * The guard sits in LockManager, the only writer of lock.json, so every command that takes a lock
 * is covered; the second half checks that no other module writes one. Twin of
 * `specs/tla/held-interrupt/CdkdHeldInterrupt.tla`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { LockManager } from '../../../src/state/lock-manager.js';
import {
  holdInterrupts,
  interruptHeld,
  lockInterruptGuardTestSeam,
  throwIfInterruptHeld,
} from '../../../src/state/lock-interrupt-guard.js';
import { withErrorHandling } from '../../../src/utils/error-handler.js';
import { stackLockTaken } from '../../../src/utils/stack-lock-taken.js';
import { FakeLockS3, s3Status } from './_fake-lock-s3.js';

vi.mock('../../../src/utils/expected-bucket-owner.js', () => ({
  expectedOwnerParam: async () => ({}),
}));

/** The signal is delivered after what follows the release has run. */
const settled = (): Promise<void> => new Promise((done) => setImmediate(done));

const key = (stack: string): string => `cdkd/${stack}/us-east-1/lock.json`;

describe('an interrupt while a stack lock is held', () => {
  let s3: FakeLockS3;
  let locks: LockManager;
  let delivered: string[];
  let exits: number[];
  let stderr: string;
  let others: ReturnType<typeof process.listeners<'SIGINT'>>;

  beforeEach(() => {
    others = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    s3 = new FakeLockS3();
    locks = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' }, { disableRenewal: true });
    delivered = [];
    exits = [];
    stderr = '';
    lockInterruptGuardTestSeam.deliver = (signal) => {
      // What the lock file looks like when the signal reaches the process.
      delivered.push(`${signal}:${[...s3.objects.keys()].join(',')}`);
    };
    lockInterruptGuardTestSeam.exit = (code) => exits.push(code);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  });
  afterEach(async () => {
    await settled();
    vi.restoreAllMocks();
    delete lockInterruptGuardTestSeam.deliver;
    delete lockInterruptGuardTestSeam.exit;
    process.removeAllListeners('SIGINT');
    for (const listener of others) process.on('SIGINT', listener);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('%s waits for the release', async (signal) => {
    await locks.acquireLock('A', 'us-east-1', 'me', 'drift-revert');
    process.emit(signal, signal);
    expect(interruptHeld()).toBe(true);
    expect(() => throwIfInterruptHeld('Nothing was written.')).toThrow(/Interrupted\. Nothing/);
    expect(delivered).toEqual([]);
    expect(stderr).toContain('press Ctrl-C again to force-quit');
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual([`${signal}:`]);
    expect(interruptHeld()).toBe(false);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('waits for the last of several locks', async () => {
    await locks.acquireLock('A', 'us-east-1');
    await locks.acquireLock('B', 'us-east-1');
    process.emit('SIGINT', 'SIGINT');
    await locks.releaseLock('B', 'us-east-1');
    await settled();
    expect(delivered).toEqual([]);
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual(['SIGINT:']);
  });

  it('holds a signal that arrives while the lock is being written', async () => {
    const open = s3.hold();
    const acquiring = locks.acquireLock('A', 'us-east-1');
    process.emit('SIGINT', 'SIGINT');
    open();
    expect(await acquiring).toBe(true);
    expect(delivered).toEqual([]);
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual(['SIGINT:']);
  });

  it('property: a signal during any lock is delivered once, and only when none is left', async () => {
    const step = fc.record({
      op: fc.constantFrom('take', 'take', 'free', 'free', 'signal', 'refused'),
      stack: fc.constantFrom('A', 'B', 'C'),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (steps) => {
        const fake = new FakeLockS3();
        const manager = new LockManager(
          fake.client(),
          { bucket: 'b', prefix: 'cdkd' },
          { disableRenewal: true }
        );
        const seen: number[] = [];
        lockInterruptGuardTestSeam.deliver = () => void seen.push(fake.objects.size);
        const held = new Set<string>();
        let waiting = false;
        let due = 0;
        const free = async (stack: string): Promise<void> => {
          if (!held.delete(stack)) return;
          await manager.releaseLock(stack, 'us-east-1');
          await settled();
          if (held.size === 0 && waiting) {
            waiting = false;
            due++;
          }
        };
        for (const { op, stack } of steps) {
          if (op === 'take' && !held.has(stack)) {
            expect(await manager.acquireLock(stack, 'us-east-1')).toBe(true);
            held.add(stack);
          } else if (op === 'refused') {
            fake.failPuts.push(s3Status('AccessDenied', 403));
            await expect(manager.acquireLock('D', 'us-east-1')).rejects.toThrow();
          } else if (op === 'free') await free(stack);
          // A second signal force-quits, which the run does not survive.
          else if (op === 'signal' && held.size > 0 && !waiting) {
            process.emit('SIGINT', 'SIGINT');
            waiting = true;
          }
          expect(interruptHeld()).toBe(waiting);
          expect(process.listenerCount('SIGINT')).toBe(held.size > 0 ? 1 : 0);
          expect(seen).toHaveLength(due);
        }
        for (const stack of [...held]) await free(stack);
        expect(seen).toEqual(Array.from({ length: due }, () => 0));
        expect(process.listenerCount('SIGINT')).toBe(0);
      })
    );
  });

  it('notes that the run took a lock, for a reader that leaves the pipe (#10006)', async () => {
    await locks.acquireLock('A', 'us-east-1');
    await locks.releaseLock('A', 'us-east-1');
    expect(stackLockTaken()).toBe(true);
  });

  it('ends the hold when the lock is not acquired', async () => {
    const other = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' }, { disableRenewal: true });
    s3.overwrite(key('A'), { owner: 'x', timestamp: 1, expiresAt: Date.now() + 60_000 });
    expect(await other.acquireLock('A', 'us-east-1')).toBe(false);
    expect(process.listenerCount('SIGINT')).toBe(0);
    s3.failPuts.push(s3Status('AccessDenied', 403));
    await expect(other.acquireLock('B', 'us-east-1')).rejects.toThrow();
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('a second %s force-quits and names the unlock command', async (signal, code) => {
    await locks.acquireLock('A', 'us-east-1', 'me', 'import');
    process.emit('SIGINT', 'SIGINT');
    process.emit(signal, signal);
    expect(exits).toEqual([code]);
    expect(stderr).toContain('cdkd force-unlock A --stack-region us-east-1');
    expect(stderr).toMatch(/--state-bucket '?b\b/);
    // Not released: an AWS call may still be in flight.
    expect(s3.objects.has(key('A'))).toBe(true);
    await locks.releaseLock('A', 'us-east-1');
  });

  it('names the unlock command when the release fails', async () => {
    await locks.acquireLock('A', 'us-east-1');
    process.emit('SIGINT', 'SIGINT');
    vi.spyOn(locks, 'deleteLock').mockRejectedValue(new Error('no network'));
    await expect(locks.releaseLock('A', 'us-east-1')).rejects.toThrow();
    await settled();
    expect(stderr).toContain('cdkd force-unlock A --stack-region us-east-1');
    expect(delivered).toHaveLength(1);
  });

  it('leaves a command that handles its own interrupts alone, and notes its lock (#10006)', async () => {
    vi.resetModules();
    const fresh = await import('../../../src/state/lock-interrupt-guard.js');
    const flag = await import('../../../src/utils/stack-lock-taken.js');
    const listener = vi.fn();
    process.on('SIGINT', listener);
    expect(flag.stackLockTaken()).toBe(false);
    fresh.holdInterrupts({ stackName: 'A', region: 'us-east-1' }).end();
    expect(flag.stackLockTaken()).toBe(true);
    process.removeListener('SIGINT', listener);

    const own = vi.fn();
    process.on('SIGINT', own);
    await locks.acquireLock('A', 'us-east-1');
    expect(process.listenerCount('SIGINT')).toBe(1);
    process.emit('SIGINT', 'SIGINT');
    expect(own).toHaveBeenCalledTimes(1);
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual([]);
  });

  it('keeps the signal although a provider listens during its wait', async () => {
    await locks.acquireLock('A', 'us-east-1');
    const wait = vi.fn();
    process.on('SIGINT', wait);
    process.emit('SIGINT', 'SIGINT');
    process.removeListener('SIGINT', wait);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(interruptHeld()).toBe(true);
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual(['SIGINT:']);
  });

  it('a lock taken again, or cleared by force, leaves no hold behind', async () => {
    await locks.acquireLock('A', 'us-east-1');
    s3.objects.clear();
    await locks.acquireLock('A', 'us-east-1');
    await locks.releaseLock('A', 'us-east-1');
    expect(process.listenerCount('SIGINT')).toBe(0);

    await locks.acquireLock('B', 'us-east-1');
    await locks.forceReleaseLock('B', 'us-east-1');
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('ends the process before the lock of the next stack is taken', async () => {
    await locks.acquireLock('A', 'us-east-1');
    process.emit('SIGINT', 'SIGINT');
    await locks.releaseLock('A', 'us-east-1');
    expect(delivered).toEqual([]);
    const next = locks.acquireLock('B', 'us-east-1');
    expect(delivered).toEqual(['SIGINT:']);
    await next;
    await locks.releaseLock('B', 'us-east-1');
    await settled();
    expect(delivered).toHaveLength(1);
  });

  it('prints the error of an interrupted run before the process ends', async () => {
    const order: string[] = [];
    lockInterruptGuardTestSeam.deliver = (signal) => void order.push(signal);
    vi.spyOn(console, 'error').mockImplementation((text) => void order.push(String(text)));
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      order.push(`exit ${code}`);
    }) as never);
    await withErrorHandling(async () => {
      await locks.acquireLock('A', 'us-east-1');
      try {
        process.emit('SIGTERM', 'SIGTERM');
        throwIfInterruptHeld('Nothing was imported.');
      } finally {
        await locks.releaseLock('A', 'us-east-1');
      }
    })();
    await settled();
    expect(order[0]).toContain('Nothing was imported.');
    expect(order.slice(1)).toEqual(['exit 143', 'SIGTERM']);
  });

  it('a hold without a lock covers the gap between two locks', async () => {
    const run = holdInterrupts();
    await locks.acquireLock('A', 'us-east-1');
    process.emit('SIGINT', 'SIGINT');
    await locks.releaseLock('A', 'us-east-1');
    await settled();
    expect(delivered).toEqual([]);
    run.end();
    run.end();
    await settled();
    expect(delivered).toEqual(['SIGINT:']);
  });
});

it('only the lock manager writes a lock object', () => {
  const files = execFileSync('git', ['ls-files', 'src'], { encoding: 'utf8' })
    .split('\n')
    .filter((file) => file.endsWith('.ts'));
  const writers = files.filter((file) => /\bputLockObject\b/.test(readFileSync(file, 'utf8')));
  expect(writers.sort()).toEqual([
    'src/state/lock-manager.ts',
    'src/state/lock-manager/acquire.ts',
    'src/state/lock-manager/renewal.ts',
  ]);
  // Whoever can name a lock object, however it spells the key. A new file here must not write one.
  const namesKey = (text: string): boolean =>
    /\b(getLockKey|lockKey)\(|lock\.json|\bLOCK_FILE_SUFFIX\b/.test(text);
  for (const sample of [
    'const key = lockKey(p, s, r); put({ Key: key, Body });',
    'put({ Key: locks.getLockKey(s, r), Body });',
    'put({ Key: `${p}/${s}/lock.json`, Body });',
  ]) {
    expect(namesKey(sample), sample).toBe(true);
  }
  expect(
    files
      .filter((file) => !file.startsWith('src/state/lock-manager'))
      .filter((file) => namesKey(readFileSync(file, 'utf8')))
      .sort()
  ).toEqual([
    'src/cli/commands/bootstrap-destroy.ts', // counts the locks that are held
    'src/cli/commands/gc/command.ts', // prints them
    'src/cli/commands/refactor-move.ts', // a sort key of the same name
    'src/cli/commands/state-bucket-ownership.ts', // a policy's resource patterns
    'src/cli/commands/state-file-keys.ts', // classifies keys
    'src/cli/commands/state-migrate.ts', // refuses while one exists
    'src/state/s3-state-backend/listing.ts', // reads whether one exists
    'src/state/state-key-layout.ts', // builds the key
  ]);
});
