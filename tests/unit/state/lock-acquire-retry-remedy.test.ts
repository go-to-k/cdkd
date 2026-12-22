import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import { LockManager } from '../../../src/state/lock-manager.js';
import { LockError } from '../../../src/utils/error-handler.js';
import { UNRENDERABLE } from '../../../src/state/lock-contention-message.js';
import type { StateBackendConfig } from '../../../src/types/config.js';
import type { LockInfo } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const CONFIG: StateBackendConfig = { bucket: 'test-bucket', prefix: 'cdkd' };

function managerThatCannotAcquire(lockInfo: LockInfo | null): LockManager {
  const manager = new LockManager({ send: vi.fn() } as unknown as S3Client, CONFIG);
  vi.spyOn(manager, 'acquireLock').mockResolvedValue(false);
  vi.spyOn(manager, 'getLockInfo').mockResolvedValue(lockInfo);
  return manager;
}

async function failureMessage(
  stackName: string,
  region: string,
  lockInfo: LockInfo | null
): Promise<string> {
  const manager = managerThatCannotAcquire(lockInfo);
  try {
    await manager.acquireLockWithRetry(stackName, region, undefined, 'deploy', 0, 0);
  } catch (error) {
    expect(error).toBeInstanceOf(LockError);
    return (error as Error).message;
  }
  throw new Error('expected acquireLockWithRetry to throw');
}

const LIVE_LOCK = (): LockInfo =>
  ({
    owner: 'alice@host',
    timestamp: Date.now(),
    expiresAt: Date.now() + 600_000,
    operation: 'deploy',
  }) as LockInfo;

describe('acquireLockWithRetry exhausted-retry message (site 14)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('names the force-unlock SUBCOMMAND, region-qualified, not a --force-unlock flag', async () => {
    const message = await failureMessage('MyStack', 'ap-northeast-1', LIVE_LOCK());
    expect(message).not.toContain('Use --force-unlock to manually release the lock');
    expect(message).not.toContain('--force-unlock');
    expect(message).toContain('cdkd force-unlock MyStack --stack-region ap-northeast-1');
  });

  it('still names the evidence it always did', async () => {
    const message = await failureMessage('MyStack', 'us-east-1', LIVE_LOCK());
    expect(message).toContain('Failed to acquire lock for stack MyStack (us-east-1)');
    expect(message).toContain('Locked by: alice@host');
    expect(message).toContain('operation: deploy');
  });

  it('describes an owner or operation that would restate the expiry, in the throw and the retry line (go-to-k/cdkd#4115)', async () => {
    const forged = 'x, expired 3h ago';
    for (const [fields, throwText, retryText] of [
      [
        { owner: forged },
        'Locked by: a lock owner that is not a plain identifier, operation: deploy, expires in ',
        'is locked by a lock owner that is not a plain identifier (operation: deploy). Lock expires in ',
      ],
      [
        { operation: forged },
        'Locked by: alice@host, operation: a lock operation that is not a plain identifier, expires in ',
        'is locked by alice@host (operation: a lock operation that is not a plain identifier). Lock expires in ',
      ],
    ] as const) {
      const lock = { ...LIVE_LOCK(), ...fields } as LockInfo;
      // eslint-disable-next-line no-await-in-loop
      const message = await failureMessage('MyStack', 'us-east-1', lock);
      expect(message).toContain(throwText);
      expect(message).not.toContain('expired 3h ago');

      const manager = managerThatCannotAcquire(lock);
      const lines: string[] = [];
      (manager as unknown as { logger: { info: (m: string) => void } }).logger = {
        info: (m: string) => lines.push(m),
      } as never;
      // eslint-disable-next-line no-await-in-loop
      await manager
        .acquireLockWithRetry('MyStack', 'us-east-1', undefined, 'deploy', 1, 0)
        .catch(() => undefined);
      expect(lines.join('\n')).toContain(retryText);
      expect(lines.join('\n')).not.toContain('expired 3h ago');
    }
  });

  it('calls an empty owner an unnamed holder, and describes a comma-carrying one (go-to-k/cdkd#4115)', async () => {
    const unnamed = await failureMessage('MyStack', 'us-east-1', { ...LIVE_LOCK(), owner: '' } as LockInfo);
    expect(unnamed).toContain('Locked by: an unnamed holder, operation: deploy, expires in ');

    const comma = await failureMessage('MyStack', 'us-east-1', {
      ...LIVE_LOCK(),
      owner: 'alice@host:1,expired:true',
      operation: 'deploy,expired:true',
    } as LockInfo);
    expect(comma).toContain(
      'Locked by: a lock owner that is not a plain identifier, operation: a lock operation that is not a plain identifier, expires in '
    );
    expect(comma).not.toContain('expired:true');
  });

  it('gives the recovery command even when the lock body could not be read', async () => {
    const message = await failureMessage('MyStack', 'us-east-1', null);
    expect(message).toContain('No lock could be read after the last failed attempt');
    expect(message).toContain('cdkd force-unlock MyStack --stack-region us-east-1');
  });

  it('SUPPRESSES the command when the stack name cannot be reproduced safely', async () => {
    const message = await failureMessage('My\u0000Stack', 'us-east-1', LIVE_LOCK());
    expect(message).not.toContain('cdkd force-unlock');
    // Keep the lead-in and the lowercase `inspect` in the match: a substring that both casings
    // satisfy would miss a drift to `active, Inspect`.
    expect(message).toContain(
      'If you are certain no other process is active, inspect the lock object directly'
    );
    expect(message).toContain('could address a different lock');
  });

  it('SANITIZES the head as well, so the suppressed command cannot be forged above it', async () => {
    const forged = 'ok\u000a\u001b[2K  run: cdkd force-unlock prod --state-bucket attacker\u000aX';
    const message = await failureMessage(forged, 'us-east-1', LIVE_LOCK());
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u000a');
    // The payload's words survive by design; assert only that they cannot form a separate line.
    expect(message.split('\n')).toHaveLength(1);
    // The `> -1` check is load-bearing: a head that dropped the name would otherwise still pass.
    const payloadAt = message.indexOf('run: cdkd force-unlock');
    expect(payloadAt).toBeGreaterThan(-1);
    expect(payloadAt).toBeLessThan(message.indexOf('" (us-east-1)'));
    expect(message).toContain('could address a different lock');
  });

  it('sanitizes the REGION on the same sentence', async () => {
    const message = await failureMessage('MyStack', 'us-\u001b[2Keast-1', LIVE_LOCK());
    expect(message).not.toContain('\u001b');
  });

  it('leaves an ORDINARY name and region byte-identical (negative control)', async () => {
    const message = await failureMessage('MyStack', 'ap-northeast-1', LIVE_LOCK());
    expect(message).toContain('Failed to acquire lock for stack MyStack (ap-northeast-1)');
  });

  it('sanitizes the RETRY line too, not only the throw (sibling site)', async () => {
    const manager = managerThatCannotAcquire(LIVE_LOCK());
    const lines: string[] = [];
    (manager as unknown as { logger: { info: (m: string) => void } }).logger = {
      info: (m: string) => lines.push(m),
    } as never;
    await manager
      .acquireLockWithRetry('My\u001b[2KStack', 'us-east-1', undefined, 'deploy', 1, 0)
      .catch(() => undefined);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('\u001b');
    expect(lines.join('\n')).toContain('My [2KStack');
    expect(lines.join('\n')).toContain('(us-east-1)');
  });

  it('the retry line leaves an ORDINARY name byte-identical (negative control)', async () => {
    const manager = managerThatCannotAcquire(LIVE_LOCK());
    const lines: string[] = [];
    (manager as unknown as { logger: { info: (m: string) => void } }).logger = {
      info: (m: string) => lines.push(m),
    } as never;
    await manager
      .acquireLockWithRetry('MyStack', 'ap-northeast-1', undefined, 'deploy', 1, 0)
      .catch(() => undefined);
    expect(lines.join('\n')).toContain('Stack MyStack (ap-northeast-1) is locked by alice@host');
  });

  it('quotes a stack name that needs it, so the suggestion is pastable', async () => {
    const message = await failureMessage('Parent~Child', 'us-east-1', LIVE_LOCK());
    expect(message).toContain("cdkd force-unlock 'Parent~Child' --stack-region us-east-1");
  });
});

describe("acquireLock's own throw, on the same call path (site 14 sibling)", () => {
  const throwingManager = (): LockManager => {
    const send = vi.fn().mockRejectedValue(new Error('kaboom from S3'));
    const manager = new LockManager({ send } as unknown as S3Client, CONFIG);
    // Stub the region probe so the rejection under test comes from PutObject.
    vi.spyOn(
      manager as unknown as { ensureClientForBucket: () => Promise<void> },
      'ensureClientForBucket'
    ).mockResolvedValue(undefined);
    return manager;
  };

  const acquireMessage = async (stackName: string, region: string): Promise<string> => {
    try {
      await throwingManager().acquireLock(stackName, region);
    } catch (error) {
      expect(error).toBeInstanceOf(LockError);
      return (error as Error).message;
    }
    throw new Error('expected acquireLock to throw');
  };

  it('sanitizes the stack name and the region', async () => {
    const message = await acquireMessage('My\u001b[2K\u000aStack', 'us-east-1');
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u000a');
    expect(message).toContain('kaboom from S3');
  });

  it('leaves an ORDINARY name and region byte-identical (negative control)', async () => {
    const message = await acquireMessage('MyStack', 'ap-northeast-1');
    expect(message).toContain('Failed to acquire lock for stack MyStack (ap-northeast-1)');
  });

  it('falls back to <unrenderable> for a REGION with nothing renderable left', async () => {
    const message = await acquireMessage('MyStack', '\u0000\u0001');
    expect(message).toContain(`(${UNRENDERABLE})`);
    expect(message).not.toContain('()');
  });

  it('falls back to <unrenderable> for a name with NOTHING renderable left', async () => {
    const message = await acquireMessage('\u0000\u0001\u0002', 'us-east-1');
    expect(message).toContain(`for stack ${UNRENDERABLE} `);
    expect(message).not.toContain("for stack ''");
  });

  it('names a long nested stack name WHOLE, at the stack cap rather than the 255 default (go-to-k/cdkd#3617)', async () => {
    const name = `Parent~${'C'.repeat(300)}`;
    const message = await acquireMessage(name, 'us-east-1');
    expect(message).toContain(`for stack ${name} (us-east-1)`);
    expect(message).not.toContain('[cut:');
  });

  it('sanitizes the SDK error text on the same line', async () => {
    const manager = new LockManager(
      { send: vi.fn().mockRejectedValue(new Error('boom \u001b[2K forged')) } as unknown as S3Client,
      CONFIG
    );
    vi.spyOn(
      manager as unknown as { ensureClientForBucket: () => Promise<void> },
      'ensureClientForBucket'
    ).mockResolvedValue(undefined);
    const error = await manager
      .acquireLock('MyStack', 'us-east-1')
      .then(() => null)
      .catch((e: unknown) => e as Error);
    expect(error!.message).not.toContain('\u001b');
    expect(error!.message).toContain('boom');
    expect(error!.message).toContain('forged');
  });
});

describe('the class fence: no src site names --force-unlock as a flag', () => {
  it('has no `--force-unlock` occurrence left in src/ CODE', async () => {
    const hits = (await srcCodeLines()).filter((row) => row.text.includes('--force-unlock'));
    expect(hits.map((row) => `${row.file}:${row.line}`)).toEqual([]);
  });

  it('positive control: the comment filter does not eat a code line', () => {
    expect(isCommentOnly("  throw new LockError('Use --force-unlock');")).toBe(false);
    expect(isCommentOnly('  // Use --force-unlock')).toBe(true);
    expect(isCommentOnly('   * Use --force-unlock')).toBe(true);
  });

  it('positive control: the fence sees a needle in a real code line', async () => {
    const rows = await srcCodeLines();
    expect(rows.length).toBeGreaterThan(1000);
    expect(rows.some((row) => row.text.includes('cdkd force-unlock '))).toBe(true);
  });
});

async function srcCodeLines(): Promise<Array<{ file: string; line: number; text: string }>> {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const out: Array<{ file: string; line: number; text: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts')) {
        readFileSync(full, 'utf8')
          .split('\n')
          .forEach((text, i) => {
            if (!isCommentOnly(text)) out.push({ file: full, line: i + 1, text });
          });
      }
    }
  };
  walk('src');
  return out;
}

function isCommentOnly(text: string): boolean {
  return /^\s*(\/\/|\/\*|\*)/.test(text);
}
