/** go-to-k/cdkd#7270: the deploy's notice about an unused NoEcho value MAC key. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import {
  noEchoMacKeyCheck,
  NOTICE_RECHECK_MS,
  resetNoEchoMacKeyChecks,
} from '../../../src/deployment/noecho-mac-key-notice.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import {
  noteNoEchoMacKeyUsed,
  resetNoEchoMacKeyCreations,
} from '../../../src/deployment/noecho-mac-key.js';

const ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const HMAC = { KeySpec: 'HMAC_256', KeyUsage: 'GENERATE_VERIFY_MAC', KeyState: 'Enabled', Arn: ARN };
const mac = `kms-hmac-sha256:${ARN}:${Buffer.from('m').toString('base64')}`;
const user = { resources: { R: { noEchoValueMacs: { Body: { P: mac } } } } };

function setup(opts: { key?: 'usable' | 'missing' | 'denied'; states?: Record<string, unknown> } = {}) {
  const kmsSend = vi.fn(async () => {
    if (opts.key === 'missing') throw Object.assign(new Error('x'), { name: 'NotFoundException' });
    if (opts.key === 'denied') {
      throw Object.assign(new Error('arn:aws:iam::123456789012:role/secret-role'), { name: 'AccessDeniedException' });
    }
    return { KeyMetadata: HMAC };
  });
  const states = opts.states ?? { A: { resources: {} } };
  const source = {
    list: vi.fn(async () => Object.keys(states).map((stackName) => ({ stackName, region: 'us-east-1' }))),
    read: vi.fn(async (name: string) => states[name] as never),
  };
  const debug = vi.fn();
  const dir = mkdtempSync(join(tmpdir(), 'notice-'));
  // One process per call: the per-process memo would otherwise answer the second.
  const check = (now: number, cacheDir: string | null = dir) => {
    resetNoEchoMacKeyChecks();
    return noEchoMacKeyCheck({
      kms: { send: kmsSend } as never,
      region: 'us-east-1',
      bucket: 'cdkd-state-123456789012',
      prefix: 'cdkd',
      source,
      cacheDir: cacheDir ?? undefined,
      debug,
      now: () => now,
    });
  };
  const run = async (now: number, cacheDir: string | null = dir) => (await check(now, cacheDir)).notice;
  return { kmsSend, source, debug, dir, run, check };
}

afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  resetNoEchoMacKeyCreations();
  resetNoEchoMacKeyChecks();
});

describe('noEchoMacKeyCheck', () => {
  it('an unused key: the notice with its retire command, on every deploy, AWS asked once a day', async () => {
    const t = setup();
    const first = await t.run(1_000);
    expect(first).toContain(`schedule-key-deletion --key-id ${ARN} --pending-window-in-days 7 --region us-east-1`);
    expect(first).toContain('another state bucket or prefix');
    // Within the day: no count, one DescribeKey confirming the key, by ARN.
    expect(await t.run(1_000 + NOTICE_RECHECK_MS - 1)).toBe(first);
    expect(t.kmsSend).toHaveBeenCalledTimes(2);
    expect((t.kmsSend.mock.calls[1] as unknown as [{ input: { KeyId: string } }])[0].input.KeyId).toBe(ARN);
    expect(t.source.list).toHaveBeenCalledTimes(1);
    // A day later the full check runs again.
    expect(await t.run(1_000 + NOTICE_RECHECK_MS)).toBe(first);
    expect(t.source.list).toHaveBeenCalledTimes(2);
  });

  it('a key a stack uses, or no key: nothing, and that answer is cached too', async () => {
    const used = setup({ states: { A: user } });
    expect(await used.run(1)).toBeUndefined();
    expect(await used.run(2)).toBeUndefined();
    expect(used.kmsSend).toHaveBeenCalledTimes(1);
    expect(used.source.list).toHaveBeenCalledTimes(1);
    const none = setup({ key: 'missing' });
    expect(await none.run(1)).toBeUndefined();
    expect(none.source.list).not.toHaveBeenCalled();
  });

  it('a key deleted since the check stops the notice at the very next deploy', async () => {
    const t = setup();
    expect(await t.run(1)).toBeDefined();
    t.kmsSend.mockImplementation(async () => ({ KeyMetadata: { ...HMAC, KeyState: 'PendingDeletion' } }));
    expect(await t.run(2)).toBeUndefined();
    // And the cache says so: no further call within the day.
    expect(await t.run(3)).toBeUndefined();
    expect(t.kmsSend).toHaveBeenCalledTimes(2);
  });

  it('a deploy with nothing to say makes no AWS call within the day', async () => {
    const t = setup({ key: 'missing' });
    await t.run(1);
    await t.run(2);
    await t.run(3);
    expect(t.kmsSend).toHaveBeenCalledTimes(1);
  });

  it('a failed check says nothing, caches nothing, and names the error only', async () => {
    const t = setup({ key: 'denied' });
    expect(await t.run(1)).toBeUndefined();
    expect(await t.run(2)).toBeUndefined();
    expect(t.kmsSend).toHaveBeenCalledTimes(2);
    expect(String(t.debug.mock.calls[0]![0])).toContain('AccessDeniedException');
    expect(String(t.debug.mock.calls[0]![0])).not.toContain('secret-role');
  });

  it('an unreadable state file withholds the notice, and the bucket is read once a day only', async () => {
    const t = setup();
    t.source.read.mockRejectedValue(new Error('newer schema'));
    expect(await t.run(1)).toBeUndefined();
    expect(await t.run(2)).toBeUndefined();
    expect(t.source.list).toHaveBeenCalledTimes(1);
  });

  it('a confirm that fails says nothing and keeps the answer; the next deploy prints again', async () => {
    const t = setup();
    expect(await t.run(1)).toBeDefined();
    t.kmsSend.mockImplementationOnce(async () => {
      throw Object.assign(new Error('x'), { name: 'ThrottlingException' });
    });
    expect(await t.run(2)).toBeUndefined();
    expect(await t.run(3)).toBeDefined();
    expect(t.source.list).toHaveBeenCalledTimes(1);
  });

  it('a key this process made MACs with is never named, cached or fresh', async () => {
    const t = setup();
    expect(await t.run(1)).toBeDefined();
    noteNoEchoMacKeyUsed(ARN);
    expect(await t.run(2)).toBeUndefined();
    // The answer was dropped: the next deploy checks afresh (and still says nothing).
    expect(await t.run(3)).toBeUndefined();
    expect(t.source.list).toHaveBeenCalledTimes(2);
  });

  it('a check outliving its deadline says nothing and stops reading the bucket', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ states: { A: { resources: {} }, B: { resources: {} } } });
      t.source.read.mockImplementation(() => new Promise(() => undefined));
      const pending = t.run(1);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await pending).toBeUndefined();
      expect(String(t.debug.mock.calls[0]![0])).toContain('TimeoutError');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cache checked in the future (a clock set back) is checked afresh', async () => {
    const t = setup();
    await t.run(10 * NOTICE_RECHECK_MS);
    await t.run(1);
    expect(t.source.list).toHaveBeenCalledTimes(2);
  });

  it('a cached key ARN that is not a plain KMS key ARN renders nothing', async () => {
    const t = setup();
    writeFileSync(
      join(t.dir, 'noecho-mac-key-notice.json'),
      JSON.stringify({ [JSON.stringify(['cdkd-state-123456789012', 'cdkd', 'us-east-1'])]: { checkedAt: 1, unusedKeyArn: 'x; rm -rf ~' } })
    );
    expect(await t.run(2)).toBeUndefined();
    expect(t.kmsSend).not.toHaveBeenCalled();
  });

  it('a corrupt cache is ignored and rewritten', async () => {
    const t = setup();
    writeFileSync(join(t.dir, 'noecho-mac-key-notice.json'), '{not json');
    expect(await t.run(1)).toBeDefined();
    expect(JSON.parse(readFileSync(join(t.dir, 'noecho-mac-key-notice.json'), 'utf8'))).toBeTypeOf('object');
  });

  it('no cache home runs the full check every time', async () => {
    const t = setup();
    await t.run(1, null);
    await t.run(2, null);
    expect(t.source.list).toHaveBeenCalledTimes(2);
  });

  it('makes no call against an AWS Emulator target', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'http://localhost:4566' }) as never);
    const t = setup();
    expect(await t.run(1)).toBeUndefined();
    expect(t.kmsSend).not.toHaveBeenCalled();
  });

  it('settled: no key, or a key a stack uses; never an unused key or a failed check', async () => {
    expect((await setup({ key: 'missing' }).check(1)).settled).toBe(true);
    expect((await setup({ states: { A: user } }).check(1)).settled).toBe(true);
    expect((await setup().check(1)).settled).toBe(false);
    expect((await setup({ key: 'denied' }).check(1)).settled).toBe(false);
    const unreadable = setup();
    unreadable.source.read.mockRejectedValue(new Error('newer schema'));
    expect((await unreadable.check(1)).settled).toBe(false);
    // Cached answers keep their verdict.
    const none = setup({ key: 'missing' });
    await none.check(1);
    expect((await none.check(2)).settled).toBe(true);
    expect(none.kmsSend).toHaveBeenCalledTimes(1);
  });

  it('an alias on a key pending deletion settles; a disabled key (still billed) does not', async () => {
    const pending = setup();
    pending.kmsSend.mockImplementation(async () => ({ KeyMetadata: { ...HMAC, KeyState: 'PendingDeletion' } }));
    expect(await pending.check(1)).toEqual({ settled: true });
    const disabled = setup();
    disabled.kmsSend.mockImplementation(async () => ({ KeyMetadata: { ...HMAC, KeyState: 'Disabled' } }));
    expect(await disabled.check(1)).toEqual({ settled: false });
  });

  it('one check per bucket, prefix and region per process, its notice printed once', async () => {
    const t = setup();
    resetNoEchoMacKeyChecks();
    const args = {
      kms: { send: t.kmsSend } as never,
      region: 'us-east-1',
      bucket: 'cdkd-state-123456789012',
      prefix: 'cdkd',
      source: t.source,
      cacheDir: undefined,
      debug: t.debug,
    };
    const [a, b] = await Promise.all([noEchoMacKeyCheck(args), noEchoMacKeyCheck(args)]);
    expect(t.source.list).toHaveBeenCalledTimes(1);
    expect([a.notice, b.notice].filter((n) => n !== undefined)).toHaveLength(1);
  });
});
