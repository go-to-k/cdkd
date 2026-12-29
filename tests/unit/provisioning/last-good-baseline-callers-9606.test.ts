import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';
import { guardReadRetryDelays, withGuardReadRetry } from '../../../src/deployment/guard-read-retry.js';
import { loadJournalRetryingThrottles, withJournaledBaselines, withReplayedBaselines } from '../../../src/deployment/journaled-baseline-scope.js';
import { keysMissingFromIncompleteRead } from '../../../src/provisioning/incomplete-cc-read.js';
import {
  lastGoodBaselineOf,
  withEarlierBaselines,
} from '../../../src/provisioning/last-good-baseline.js';

/**
 * go-to-k/cdkd#9606: whether a Cloud Control read is complete is judged by the last good baseline,
 * which after an unfinished deploy only the journal holds. The check looks it up itself, in the
 * scope its command installs, so each caller must run in one.
 *
 * Outside this list: a file that calls `readCcResourceModel` directly (without evidence it judges
 * nothing), and `provisioning/providers/`, whose own reads are not Cloud Control's.
 */

const root = join(import.meta.dirname, '../../../src');
const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts') && !file.startsWith('provisioning/providers/'))
  .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
const matching = (pattern: RegExp): string[] =>
  files.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

const DEPLOY = 'deployment/deploy-engine/deploy-run.ts';
const ROLLBACK = 'deployment/rollback-executor.ts';
const DRIFT = 'cli/commands/drift/detect.ts';
const REVERT = 'cli/commands/drift/revert.ts';
const REFRESH = 'cli/commands/state/refresh-observed-stack.ts';
const IMPORT = 'cli/commands/import/observed-capture.ts';
const EVERY = [DEPLOY, ROLLBACK, DRIFT, REVERT, REFRESH, IMPORT];

/** Each file that judges a read, and the scopes it runs in. */
const JUDGES: Record<string, readonly string[]> = {
  'deployment/complete-live-read.ts': EVERY,
  'deployment/deploy-engine/masking.ts': [DEPLOY],
  'deployment/deploy-engine/observed-capture.ts': [DEPLOY],
  'deployment/rollback-executor/replay-cc-removal-keep.ts': [ROLLBACK],
  'deployment/rollback-executor/replay-earlier-values.ts': [ROLLBACK],
  'deployment/rollback-executor/replay-noecho.ts': [ROLLBACK],
  'deployment/unsettled-convergence.ts': [DEPLOY, ROLLBACK, REVERT],
  'provisioning/cloud-control/late-apply-settle.ts': [DEPLOY, ROLLBACK, REVERT],
  'provisioning/cloud-control/read.ts': EVERY,
  'provisioning/incomplete-cc-read.ts': EVERY,
};

/** Each other file that reads a resource: the read judges itself, or proves existence alone. */
const READERS: Record<string, readonly string[] | 'existence'> = {
  [DRIFT]: [DRIFT],
  [IMPORT]: [IMPORT],
  [REFRESH]: [REFRESH],
  'deployment/deploy-engine/deploy-flow/destroy-unsettled.ts': 'existence',
  'deployment/deleted-outside-cdkd.ts': 'existence',
  'deployment/held-copy-gone.ts': 'existence',
  // Never of a record Cloud Control made.
  'deployment/read-only-attribute-healer.ts': 'existence',
  // Reads one tag, never of a record Cloud Control made.
  'deployment/rollback-executor/recreate-marker.ts': 'existence',
  'deployment/rollback-executor/replaced-survivor.ts': 'existence',
  'deployment/rollback-executor/replay-lost-resolvers.ts': 'existence',
  'deployment/rollback-executor/replay-observed-refresh.ts': [ROLLBACK],
  'provisioning/cloud-control-provider.ts': EVERY,
};

describe('the baseline a Cloud Control read is held to', () => {
  it('lists every file that judges a read', () => {
    expect(
      matching(/\b(?:keysMissingFromIncompleteRead|refuseIncompleteRead|completeLiveRead)(?:<T>)?\(/)
    ).toEqual(Object.keys(JUDGES).sort());
  });

  it('lists every file that reads a resource', () => {
    const readers = matching(/\breadCurrentState!?(?:\?\.)?\(|\breadCurrentState\??\.bind\(/).filter((file) => !(file in JUDGES));
    expect(readers).toEqual(Object.keys(READERS).sort());
  });

  it('is looked up by the check alone', () => {
    expect(matching(/\blastGoodBaselineOf\(/)).toEqual([
      'provisioning/incomplete-cc-read.ts',
      'provisioning/last-good-baseline.ts',
    ]);
    expect(matching(/new IncompleteReadError\(/).filter((file) => !(file in JUDGES))).toEqual([]);
  });

  it('has a scope in every command that reads', () => {
    const scoped = new Set(matching(/\bwith(?:Earlier|Journaled|Replayed)Baselines\(/));
    const needed = [...Object.values(JUDGES), ...Object.values(READERS)].flatMap((scopes) =>
      scopes === 'existence' ? [] : [...scopes]
    );
    expect([...new Set(needed)].filter((file) => !scoped.has(file))).toEqual([]);
  });
});

describe('the lookup of the last good baseline', () => {
  const asked = { logicalId: 'R', physicalId: 'p', resourceType: 'T' };
  const held = (over: object = {}) => ({
    physicalId: 'p',
    resourceType: 'T',
    provisionedBy: 'cc-api' as const,
    observedProperties: { From: 'outer' },
    ...over,
  });

  it.each([
    ['nothing', undefined, 'outer'],
    ['a record of its own', held({ observedProperties: { From: 'inner' } }), 'inner'],
    ['a record without a baseline', held({ observedProperties: undefined }), 'outer'],
    ['the record of another resource', held({ physicalId: 'q', observedProperties: { From: 'other' } }), 'outer'],
    ['the record of another type', held({ resourceType: 'U', observedProperties: { From: 'other' } }), 'outer'],
  ])('an inner scope that knows %s', async (_name, inner, from) => {
    const found = await withEarlierBaselines(
      () => held(),
      () => withEarlierBaselines(() => inner, () => lastGoodBaselineOf(asked, {}))
    );
    expect(found).toEqual({ baseline: { From: from }, fromCloudControl: true });
  });

  it.each([
    ['a key this resource never answers', ['ReplicationGroupDescription'], 0],
    ['any other required key', [], 1],
  ])('is asked for by the absence of %s: %j, %i time(s)', async (_name, unreadKeys, times) => {
    const lookup = vi.fn(() => undefined);
    await withEarlierBaselines(lookup, () =>
      keysMissingFromIncompleteRead(
        { ...asked, resourceType: 'AWS::ElastiCache::ReplicationGroup' },
        { ReplicationGroupId: 'p', Port: 1 },
        { unreadKeys: new Set(unreadKeys) }
      )
    );
    expect(lookup).toHaveBeenCalledTimes(times);
  });

  it('is not asked for by a required key AWS never returns', async () => {
    const lookup = vi.fn(() => undefined);
    const missing = await withEarlierBaselines(lookup, () =>
      keysMissingFromIncompleteRead(
        { ...asked, resourceType: 'AWS::EC2::LaunchTemplate' },
        { LaunchTemplateId: 'p' },
        { properties: { LaunchTemplateData: { ImageId: 'ami' } } }
      )
    );
    expect(missing).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('names the journal a command could not read', async () => {
    const load = vi.fn(async () => {
      throw new Error('refused');
    });
    const other = { ...asked, logicalId: 'Other', physicalId: 'o' };
    await withJournaledBaselines({}, load, async () => {
      await expect(lastGoodBaselineOf(asked, {})).rejects.toThrow('rollback journal');
      await expect(lastGoodBaselineOf(other, {})).rejects.toThrow('rollback journal');
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    [1, 2],
    [9, 5],
  ])('a journal throttled %i times is read %i times, by the loader alone', async (throttled, reads) => {
    guardReadRetryDelays.sleep = async () => {};
    let calls = 0;
    const backend = {
      loadRollbackJournal: async () => {
        if (++calls <= throttled) throw Object.assign(new Error('slow'), { name: 'SlowDown' });
        return null;
      },
    };
    const load = () => loadJournalRetryingThrottles(backend, 'S', 'us-east-1');
    await withJournaledBaselines({}, load, async () => {
      const read = withGuardReadRetry(() => lastGoodBaselineOf(asked, {}), 'R');
      if (throttled < 5) await expect(read).resolves.toMatchObject({ baseline: undefined });
      else await expect(read).rejects.toThrow('rollback journal');
    });
    expect(calls).toBe(reads);
  });

  it('reads the journal once for two resources', async () => {
    const load = vi.fn(async () => null);
    await withJournaledBaselines({}, load, async () => {
      await lastGoodBaselineOf(asked, {});
      await lastGoodBaselineOf({ ...asked, logicalId: 'Other', physicalId: 'o' }, {});
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('passes over another copy in a replay for the right one in an older segment', async () => {
    const record = (physicalId: string): ResourceState => ({
      ...held({ physicalId, observedProperties: { From: physicalId } }),
      properties: {},
      attributes: {},
      dependencies: [],
    });
    const older = {
      timestamp: 1,
      operations: [
        { logicalId: 'R', changeType: 'UPDATE', resourceType: 'T', physicalId: 'p', previousState: record('p'), properties: {} },
      ],
    };
    const found = await withReplayedBaselines(
      [{ logicalId: 'R', previousState: record('copy') }],
      { R: record('copy') },
      { segments: [older] as never },
      () => lastGoodBaselineOf(asked, {})
    );
    expect(found.baseline).toEqual({ From: 'p' });
  });

  it('prefers the baseline of the record', async () => {
    const own = { baseline: { From: 'record' }, baselineFromCloudControl: false };
    expect(await withEarlierBaselines(() => held(), () => lastGoodBaselineOf(asked, own))).toEqual({
      baseline: { From: 'record' },
      fromCloudControl: false,
    });
  });
});
