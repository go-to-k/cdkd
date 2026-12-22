import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { displaySafe } from '../../../src/utils/display-safe.js';
import {
  normalizeReplicationRules,
  warnIfPurgeIsReplicated,
  clearReplicationProbeCache,
  DEFAULT_PURGED_OBJECT_DESCRIPTION,
} from '../../../src/state/s3-replication-purge-gap.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';

const BUCKET = 'cdkd-state-123456789012';
const KEY = 'cdkd/MyStack/us-east-1/rollback-journal.json';

interface Recorded {
  name: string;
  bucket: string | undefined;
  owner: string | undefined;
}

describe('S3 replication purge gap (issue #2447)', () => {
  let recorded: Recorded[];
  let warn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearReplicationProbeCache();
    recorded = [];
    warn = vi.fn();
  });

  const logger = (): { warn: (m: string) => void } => ({
    warn: warn as unknown as (m: string) => void,
  });

  const stub = (
    answer: (() => unknown) | unknown
  ): { send: (cmd: unknown) => Promise<unknown> } => ({
    send: (cmd: unknown) => {
      const c = cmd as {
        constructor: { name: string };
        input: { Bucket?: string; ExpectedBucketOwner?: string };
      };
      recorded.push({
        name: c.constructor.name,
        bucket: c.input.Bucket,
        owner: c.input.ExpectedBucketOwner,
      });
      if (typeof answer === 'function') return Promise.resolve((answer as () => unknown)());
      return Promise.resolve(answer);
    },
  });

  const s3Error = (code: string, status?: number): Error => {
    const error = new Error(`${code}: refused`) as Error & {
      $metadata?: { httpStatusCode: number };
    };
    error.name = code;
    if (status !== undefined) error.$metadata = { httpStatusCode: status };
    return error;
  };

  const enabledRule = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    Status: 'Enabled',
    Destination: { Bucket: 'arn:aws:s3:::cdkd-state-replica' },
    ...over,
  });

  describe('normalizeReplicationRules', () => {
    it('reads the V2 `Filter.Prefix`', () => {
      expect(
        normalizeReplicationRules({ Rules: [enabledRule({ Filter: { Prefix: 'cdkd/' } })] })
      ).toEqual([{ prefix: 'cdkd/', destination: 'cdkd-state-replica', enabled: true }]);
    });

    it('reads the V2 `Filter.And.Prefix` when the rule combines prefix and tags', () => {
      expect(
        normalizeReplicationRules({
          Rules: [enabledRule({ Filter: { And: { Prefix: 'cdkd/' } } })],
        })
      ).toEqual([{ prefix: 'cdkd/', destination: 'cdkd-state-replica', enabled: true }]);
    });

    it('reads the V1 top-level `Prefix` when there is no `Filter`', () => {
      expect(normalizeReplicationRules({ Rules: [enabledRule({ Prefix: 'cdkd/' })] })).toEqual([
        { prefix: 'cdkd/', destination: 'cdkd-state-replica', enabled: true },
      ]);
    });

    it('treats a TAG-ONLY filter as covering EVERYTHING, not as covering nothing', () => {
      expect(
        normalizeReplicationRules({
          Rules: [enabledRule({ Filter: { Tag: { Key: 'a' } } as never })],
        })
      ).toEqual([{ prefix: '', destination: 'cdkd-state-replica', enabled: true }]);
    });

    it('treats an EMPTY `Filter` as the whole bucket rather than falling back to `Prefix`', () => {
      expect(
        normalizeReplicationRules({
          Rules: [enabledRule({ Filter: {}, Prefix: 'somewhere-else/' })],
        })
      ).toEqual([{ prefix: '', destination: 'cdkd-state-replica', enabled: true }]);
    });

    it('treats a rule with neither `Filter` nor `Prefix` as the whole bucket', () => {
      expect(normalizeReplicationRules({ Rules: [enabledRule()] })).toEqual([
        { prefix: '', destination: 'cdkd-state-replica', enabled: true },
      ]);
    });

    it('KEEPS a Disabled rule, flagged, and treats a missing Status as enabled', () => {
      expect(
        normalizeReplicationRules({
          Rules: [
            enabledRule({ Status: 'Disabled', Destination: { Bucket: 'arn:aws:s3:::off' } }),
            { Destination: { Bucket: 'arn:aws:s3:::unstated' } },
          ],
        })
      ).toEqual([
        { prefix: '', destination: 'off', enabled: false },
        { prefix: '', destination: 'unstated', enabled: true },
      ]);
    });

    it('strips the bucket ARN in ANY partition and names a cross-account destination', () => {
      expect(
        normalizeReplicationRules({
          Rules: [
            enabledRule({ Destination: { Bucket: 'arn:aws-cn:s3:::cn-replica' } }),
            enabledRule({
              Destination: { Bucket: 'arn:aws:s3:::other-acct', Account: '999988887777' },
            }),
            enabledRule({ Destination: {} }),
            enabledRule({ Destination: undefined }),
          ],
        }).map((r) => r.destination)
      ).toEqual([
        'cn-replica',
        'other-acct (account 999988887777)',
        '<destination not named by the replication rule>',
        '<destination not named by the replication rule>',
      ]);
    });

    it('returns nothing for an empty rule list', () => {
      expect(normalizeReplicationRules({})).toEqual([]);
      expect(normalizeReplicationRules({ Rules: [] })).toEqual([]);
    });
  });

  describe('warnIfPurgeIsReplicated', () => {
    it('WARNS, naming the destination and what survives, when a rule covers the key', async () => {
      const s3 = stub({
        ReplicationConfiguration: { Rules: [enabledRule({ Filter: { Prefix: 'cdkd/' } })] },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: logger(),
        objectDescription: 'the rollback journal',
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain(BUCKET);
      expect(message).toContain('cdkd-state-replica');
      expect(message).toContain('the rollback journal');
      expect(message).toContain('NEVER replicates a version-id delete');
      expect(message).toContain('list-object-versions');
    });

    it('falls back to the SHARED default description when the caller names nothing', async () => {
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(String(warn.mock.calls[0]![0])).toContain(DEFAULT_PURGED_OBJECT_DESCRIPTION);
    });

    it('is SILENT when an enabled rule replicates a DIFFERENT prefix', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [enabledRule({ Filter: { Prefix: 'analytics/' } })],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(warn).not.toHaveBeenCalled();
    });

    it('WARNS about a Disabled rule too, and says the rule is disabled', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [enabledRule({ Status: 'Disabled', Filter: { Prefix: 'cdkd/' } })],
        },
      });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain('cdkd-state-replica');
      expect(message).toContain('rule currently Disabled');
    });

    it('reads ReplicationConfigurationNotFoundError as the ANSWER "not replicated", not as a failure', async () => {
      // Silence alone is unfalsifiable (unknown errors are silent too); caching, with no second
      // call, is the discriminator.
      const s3 = stub(() => {
        throw s3Error('ReplicationConfigurationNotFoundError', 404);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(warn).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
    });

    it('reads a 200 with no ReplicationConfiguration as "not replicated" too', async () => {
      const s3 = stub({});
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(warn).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
    });

    it('does not WARN on AccessDenied, and does not retry it', async () => {
      const s3 = stub(() => {
        throw s3Error('AccessDenied', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(warn).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
    });

    it('caches a SUCCESSFUL probe per bucket but re-evaluates coverage per call', async () => {
      const s3 = stub({
        ReplicationConfiguration: { Rules: [enabledRule({ Filter: { Prefix: 'cdkd/' } })] },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, ['elsewhere/x.json'], { logger: logger() });

      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.name).toBe('GetBucketReplicationCommand');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('RETRIES a transient failure instead of caching it', async () => {
      let attempt = 0;
      const s3 = stub(() => {
        attempt += 1;
        if (attempt === 1) throw s3Error('SlowDown', 503);
        return { ReplicationConfiguration: { Rules: [enabledRule()] } };
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(warn).not.toHaveBeenCalled();

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('threads ExpectedBucketOwner onto the probe', async () => {
      const s3 = stub({});
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        requestFields: { ExpectedBucketOwner: '123456789012' },
        logger: logger(),
      });
      expect(recorded[0]!.owner).toBe('123456789012');
      expect(recorded[0]!.bucket).toBe(BUCKET);
    });

    it('sends nothing at all for an empty key list', async () => {
      await warnIfPurgeIsReplicated(stub({}), BUCKET, [], { logger: logger() });
      expect(recorded).toEqual([]);
    });

    it('never throws, even when the probe rejects with a non-Error', async () => {
      const s3 = { send: () => Promise.reject('not an Error') };
      await expect(
        warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() })
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it('never throws when the warning SINK throws', async () => {
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });
      await expect(
        warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
          logger: {
            warn: () => {
              throw new Error('sink is gone');
            },
          },
        })
      ).resolves.toBeUndefined();
    });

    it("the recovery command carries the run's explicit --profile (go-to-k/cdkd#3959)", async () => {
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: { Rules: [dest('r1'), dest('r2'), dest('r3'), dest('r4')] },
      });
      setPasteableAwsProfile('prod');
      try {
        await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      } finally {
        setPasteableAwsProfile(undefined);
      }
      expect(String(warn.mock.calls[0]![0])).toContain(
        `aws --profile prod s3api get-bucket-replication --bucket ${BUCKET} lists them all`
      );
    });

    it('de-duplicates destinations and elides past the third', async () => {
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [dest('r1'), dest('r1'), dest('r2'), dest('r3'), dest('r4')],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain('Destination(s): r1, r2, r3');
      expect(message).toContain('(and 1 more;');
      expect(message).toContain(`aws s3api get-bucket-replication --bucket ${BUCKET}`);
      expect(message).not.toContain('r4');
    });

    it('warns when ONE of several keys is covered, not only when every key is', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [enabledRule({ Filter: { Prefix: 'cdkd/' } })],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, ['elsewhere/x.json', KEY], { logger: logger() });

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('is SILENT when NONE of several keys is covered', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [enabledRule({ Filter: { Prefix: 'cdkd/' } })],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, ['elsewhere/x.json', 'other/y.json'], {
        logger: logger(),
      });

      expect(warn).not.toHaveBeenCalled();
    });

    it('caches an authorization refusal that carries NO http status', async () => {
      const s3 = stub(() => {
        throw s3Error('AccessDeniedException');
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(recorded).toHaveLength(1);
    });

    it('caches a 403 whose error code is NOT in the denial list', async () => {
      const s3 = stub(() => {
        throw s3Error('Forbidden', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(recorded).toHaveLength(1);
    });

    it('RETRIES a credential-propagation 403 instead of caching it', async () => {
      let attempt = 0;
      const s3 = stub(() => {
        attempt += 1;
        if (attempt === 1) throw s3Error('InvalidAccessKeyId', 403);
        return { ReplicationConfiguration: { Rules: [enabledRule()] } };
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reports an undeterminable probe through the caller\'s DEBUG sink', async () => {
      const debug = vi.fn<(m: string) => void>();
      const s3 = stub(() => {
        throw s3Error('AccessDenied', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: { warn: warn as unknown as (m: string) => void, debug },
      });

      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledTimes(1);
      const message = String(debug.mock.calls[0]![0]);
      expect(message).toContain(BUCKET);
      expect(message).toContain('s3:GetReplicationConfiguration');
      expect(message).toContain('AccessDenied');
    });

    it('sanitizes the AWS-supplied REASON on the debug line', async () => {
      const debug = vi.fn<(m: string) => void>();
      const s3 = stub(() => {
        throw s3Error('AccessDenied\u001b[31m', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: { warn: warn as unknown as (m: string) => void, debug },
      });

      const message = String(debug.mock.calls[0]![0]);
      expect(message).toContain(displaySafe('AccessDenied\u001b[31m: refused'));
      expect(message).not.toContain('\u001b[31m');
    });

    it('calls the caller\'s `debug` as a METHOD, so a `this`-reading sink works', async () => {
      const seen: string[] = [];
      const sink = {
        prefix: 's3-replication-check',
        warn: warn as unknown as (m: string) => void,
        debug(message: string): void {
          // Must read `this`, so that a bare (unbound) call throws.
          seen.push(`[${this.prefix}] ${message}`);
        },
      };
      const s3 = stub(() => {
        throw s3Error('AccessDenied', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: sink });

      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('[s3-replication-check]');
    });

    it('warns ONCE per object description and demotes the repeats to debug', async () => {
      const debug = vi.fn<(m: string) => void>();
      const sink = { warn: warn as unknown as (m: string) => void, debug };
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: { Rules: [dest('zulu'), dest('alpha')] },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: sink, objectDescription: 'a' });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: sink, objectDescription: 'a' });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledTimes(1);
      expect(String(debug.mock.calls[0]![0])).toContain('already reported once this run');
      expect(String(debug.mock.calls[0]![0])).toContain('alpha, zulu');
    });

    it('uses the SHARED default on the demoted repeat line too', async () => {
      const debug = vi.fn<(m: string) => void>();
      const sink = { warn: warn as unknown as (m: string) => void, debug };
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: sink });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: sink });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledTimes(1);
      expect(String(debug.mock.calls[0]![0])).toContain(DEFAULT_PURGED_OBJECT_DESCRIPTION);
    });

    it('gives each object description its OWN slot, so a demoted caller cannot eat another\'s', async () => {
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: logger(),
        objectDescription: 'the lock heartbeat',
      });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: logger(),
        objectDescription: 'the rollback journal',
      });

      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[1]![0])).toContain('the rollback journal');
    });

    it('keys the probe cache on the OWNER assertion as well as the bucket', async () => {
      const s3 = stub(() => {
        throw s3Error('AccessDenied', 403);
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        requestFields: { ExpectedBucketOwner: '123456789012' },
        logger: logger(),
      });

      expect(recorded).toHaveLength(2);
    });

    it('shares ONE in-flight probe between concurrent callers', async () => {
      let release: (value: unknown) => void = () => {};
      const s3 = stub(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      );

      const first = warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: logger(),
        objectDescription: 'first',
      });
      const second = warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: logger(),
        objectDescription: 'second',
      });
      release({ ReplicationConfiguration: { Rules: [enabledRule()] } });
      await Promise.all([first, second]);

      expect(recorded).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('does not poison the cache when the SDK rejects with a non-object', async () => {
      let attempt = 0;
      const s3 = stub(() => {
        attempt += 1;
        if (attempt === 1) throw null;
        return { ReplicationConfiguration: { Rules: [enabledRule()] } };
      });
      const debug = vi.fn<(m: string) => void>();

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], {
        logger: { warn: warn as unknown as (m: string) => void, debug },
      });
      expect(warn).not.toHaveBeenCalled();
      expect(String(debug.mock.calls[0]![0])).toContain(': null');
      expect(String(debug.mock.calls[0]![0])).not.toContain('Cannot read properties');

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('classifies on `Code` when `name` is specific but uninformative', async () => {
      let attempt = 0;
      const s3 = stub(() => {
        attempt += 1;
        if (attempt === 1) {
          const e = s3Error('SomeWrapperError', 403) as Error & { Code?: string };
          e.Code = 'InvalidAccessKeyId';
          throw e;
        }
        return { ReplicationConfiguration: { Rules: [enabledRule()] } };
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reads `Code` when `name` is the GENERIC `Error`', async () => {
      const s3 = stub(() => {
        const e = new Error('denied') as Error & { Code?: string };
        e.Code = 'AccessDenied';
        throw e;
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(warn).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
    });

    it('survives a rejection whose `name` getter throws', async () => {
      let attempt = 0;
      const s3 = {
        send: (cmd: unknown) => {
          const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
          recorded.push({ name: c.constructor.name, bucket: undefined, owner: undefined });
          attempt += 1;
          if (attempt === 1) {
            return Promise.reject({
              get name(): string {
                throw new Error('name getter exploded');
              },
            });
          }
          return Promise.resolve({ ReplicationConfiguration: { Rules: [enabledRule()] } });
        },
      };

      await expect(
        warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() })
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reports a rejection whose own stringification throws instead of out-throwing it (go-to-k/cdkd#3361)', async () => {
      const debug = vi.fn<(m: string) => void>();
      let attempt = 0;
      const s3 = {
        send: (cmd: unknown) => {
          const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
          recorded.push({ name: c.constructor.name, bucket: undefined, owner: undefined });
          attempt += 1;
          if (attempt === 1) {
            return Promise.reject({
              name: 'Weird',
              toString() {
                throw new Error('stringification exploded');
              },
            });
          }
          return Promise.resolve({ ReplicationConfiguration: { Rules: [enabledRule()] } });
        },
      };

      await expect(
        warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: { warn: logger().warn, debug } })
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledTimes(1);
      const line = String(debug.mock.calls[0]?.[0]);
      expect(line).toContain(': a value that could not be converted to text');
      expect(line).not.toContain('stringification exploded');

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });
      expect(recorded).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('warns again for a DIFFERENT destination set under the same description', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [
            enabledRule({
              Filter: { Prefix: 'cdkd/' },
              Destination: { Bucket: 'arn:aws:s3:::replica-a' },
            }),
            enabledRule({
              Filter: { Prefix: 'cdkd/prod' },
              Destination: { Bucket: 'arn:aws:s3:::replica-b' },
            }),
          ],
        },
      });
      const desc = 'the rollback journal';

      await warnIfPurgeIsReplicated(s3, BUCKET, ['cdkd/dev/us-east-1/rollback-journal.json'], {
        logger: logger(),
        objectDescription: desc,
      });
      await warnIfPurgeIsReplicated(s3, BUCKET, ['cdkd/prod/us-east-1/rollback-journal.json'], {
        logger: logger(),
        objectDescription: desc,
      });

      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[0]![0])).toContain('replica-a');
      expect(String(warn.mock.calls[0]![0])).not.toContain('replica-b');
      expect(String(warn.mock.calls[1]![0])).toContain('replica-b');
    });

    it('gives each BUCKET its own warn slot', async () => {
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger(), objectDescription: 'x' });
      await warnIfPurgeIsReplicated(s3, 'cdkd-state-999988887777', [KEY], {
        logger: logger(),
        objectDescription: 'x',
      });

      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[1]![0])).toContain('cdkd-state-999988887777');
    });

    it('does NOT burn the warn slot when the sink throws', async () => {
      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });
      let firstCall = true;
      const flaky = {
        warn: (m: string) => {
          if (firstCall) {
            firstCall = false;
            throw new Error('sink is gone');
          }
          (warn as unknown as (s: string) => void)(m);
        },
      };

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: flaky });
      expect(warn).not.toHaveBeenCalled();

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: flaky });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('appends no tail when the destination count is exactly the naming cap', async () => {
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: { Rules: [dest('r1'), dest('r2'), dest('r3')] },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain('Destination(s): r1, r2, r3');
      // Match `(and 0 more`, not `more)`: this tail reads `more; aws s3api ...`, so a `more)`
      // needle never matches.
      expect(message).not.toContain('(and 0 more');
    });

    it('sanitizes the BUCKET in the pasteable recovery command', async () => {
      const nastyBucket = 'cdkd-state\u001b[31m-000000000000';
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [dest('r1'), dest('r2'), dest('r3'), dest('r4')],
        },
      });

      await warnIfPurgeIsReplicated(s3, nastyBucket, [KEY], { logger: logger() });

      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain(`--bucket ${displaySafe(nastyBucket, { asciiOnly: true })}`);
      expect(message).toContain(`s3://${displaySafe(nastyBucket, { asciiOnly: true })}`);
      expect(message).not.toContain(nastyBucket);
    });

    it('keys the warn slot on the RAW bucket, so two buckets cannot collapse into one', async () => {
      const rawA = 'cdkd-state-a\u001bb';
      const rawB = 'cdkd-state-a b';
      expect(displaySafe(rawA, { asciiOnly: true })).toBe(displaySafe(rawB, { asciiOnly: true }));

      const s3 = stub({ ReplicationConfiguration: { Rules: [enabledRule()] } });
      await warnIfPurgeIsReplicated(s3, rawA, [KEY], { logger: logger(), objectDescription: 'x' });
      await warnIfPurgeIsReplicated(s3, rawB, [KEY], { logger: logger(), objectDescription: 'x' });

      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('names destinations in SORTED order, not in rule order', async () => {
      const dest = (name: string): Record<string, unknown> =>
        enabledRule({ Destination: { Bucket: `arn:aws:s3:::${name}` } });
      const s3 = stub({
        ReplicationConfiguration: { Rules: [dest('zulu'), dest('alpha'), dest('mike')] },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(String(warn.mock.calls[0]![0])).toContain('Destination(s): alpha, mike, zulu');
    });

    it('names a CROSS-ACCOUNT destination with its account id', async () => {
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [
            enabledRule({
              Destination: { Bucket: 'arn:aws:s3:::other-acct', Account: '999988887777' },
            }),
          ],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      expect(String(warn.mock.calls[0]![0])).toContain('other-acct (account 999988887777)');
    });

    it('sanitizes the AWS-supplied destination name before it reaches a terminal', async () => {
      const nasty = 'repl\u001b[31mica \u0000';
      const s3 = stub({
        ReplicationConfiguration: {
          Rules: [enabledRule({ Destination: { Bucket: `arn:aws:s3:::${nasty}` } })],
        },
      });

      await warnIfPurgeIsReplicated(s3, BUCKET, [KEY], { logger: logger() });

      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain(displaySafe(nasty));
      expect(message).not.toContain('\u001b[31m');
      expect(message).not.toContain('\u0000');
    });
  });
});
