/**
 * go-to-k/cdkd#10004: with stdout piped, readline leaves Ctrl-C to the process, where the listener
 * that waits for the work in progress would wait for the answer to this question.
 */
import { PassThrough } from 'node:stream';
import * as readline from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { askQuestion } from '../../../src/cli/commands/confirm-prompt.js';
import {
  holdInterrupts,
  lockInterruptGuardTestSeam,
} from '../../../src/state/lock-interrupt-guard.js';

const settled = (): Promise<void> => new Promise((done) => setImmediate(done));

describe('a question while an interrupt waits for the lock', () => {
  const others = process.listeners('SIGINT');
  afterEach(() => {
    vi.restoreAllMocks();
    delete lockInterruptGuardTestSeam.deliver;
    process.removeAllListeners('SIGINT');
    for (const listener of others) process.on('SIGINT', listener);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('%s ends the question', async (signal) => {
    process.removeAllListeners('SIGINT');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const delivered = vi.fn();
    lockInterruptGuardTestSeam.deliver = delivered;
    const hold = holdInterrupts({ stackName: 'A', region: 'us-east-1' });
    const before = process.listenerCount(signal);
    const rl = readline.createInterface({ input: new PassThrough(), output: new PassThrough() });
    const asked = askQuestion(rl, 'Continue? ');
    process.emit(signal, signal);
    await expect(asked).rejects.toThrow(/abort/i);
    await expect(askQuestion(rl, 'Continue? ')).rejects.toThrow('Nothing was confirmed.');
    rl.close();
    expect(process.listenerCount(signal)).toBe(before);
    hold.end();
    await settled();
    expect(delivered).toHaveBeenCalledWith(signal);
  });

  it('takes the answer, and leaves no listener', async () => {
    const own = vi.fn();
    process.on('SIGINT', own);
    const before = process.listenerCount('SIGINT');
    const input = new PassThrough();
    const rl = readline.createInterface({ input, output: new PassThrough() });
    const asked = askQuestion(rl, 'Continue? ');
    input.write('y\n');
    expect(await asked).toBe('y');
    rl.close();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('every question goes through it', () => {
    const files = execFileSync('git', ['ls-files', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => file.endsWith('.ts'));
    expect(files.filter((file) => /\.question\(/.test(readFileSync(file, 'utf8')))).toEqual([
      'src/cli/commands/confirm-prompt.ts',
    ]);
  });
});
