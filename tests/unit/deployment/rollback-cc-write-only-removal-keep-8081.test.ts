/**
 * go-to-k/cdkd#8081, the rollback direction: a revert through Cloud Control
 * toward a record WITHOUT a write-only top-level property the deploy refuses
 * to remove sends nothing (the update strips write-only keys), so AWS keeps
 * the value the reverted update sent.
 *
 * - The completed op's revert keeps the forward record's value: recorded and
 *   warned, as #8039 does for its rows. Driven over every refused write-only
 *   row through the keep's own selection, so a new row is covered.
 * - The failed op's revert cannot read a write-only value back: it warns that
 *   AWS may keep the value, and never sends the attempted one.
 * - An SDK route, a delete parameter, and a row #8040 measured are untouched.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import {
  ccWriteOnlyRemovalLedgerOwns,
  decideCcWriteOnlyRemoval,
} from '../../../src/provisioning/cc-write-only-removals.js';
import { topLevelRequiredDecides } from '../../../src/provisioning/cc-top-level-removals.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TABLE = 'AWS::Cassandra::Table';
const BASE = { KeyspaceName: 'ks', TableName: 't' };
const FORWARD = [{ Region: 'us-west-2', ReadCapacityUnits: 6 }];

function res(type: string, properties: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'ks|t',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties,
    attributes: {},
    dependencies: [],
  };
}

/** Reads made before the revert was sent. One after it looks for what the failed deploy left (go-to-k/cdkd#9067). */
const readsBeforeUpdate = (run: { readCurrentState: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }): number => {
  const sent = run.update.mock.invocationCallOrder[0] ?? Infinity;
  return run.readCurrentState.mock.invocationCallOrder.filter((order) => order < sent).length;
};

async function runArm(
  arm: 'revert' | 'revert-failed',
  opts: {
    type?: string;
    restored: Record<string, unknown>;
    current: Record<string, unknown>;
    attempted?: Record<string, unknown>;
    route?: 'cc-api' | 'sdk';
  }
) {
  const type = opts.type ?? TABLE;
  const update = vi.fn().mockResolvedValue({ physicalId: 'ks|t' });
  const readCurrentState = vi.fn(async () => ({ ...BASE }));
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({
        provider: { update, readCurrentState },
        provisionedBy: opts.route ?? 'cc-api',
      }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    physicalId: 'ks|t',
    provisionedBy: opts.route ?? 'cc-api',
    previousState: res(type, opts.restored),
    ...(opts.attempted !== undefined && { attemptedProperties: opts.attempted }),
  };
  const state: Record<string, ResourceState> = { R: res(type, opts.current) };
  const outcome =
    arm === 'revert'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
  expect(outcome.failures).toBe(0);
  return {
    update,
    readCurrentState,
    record: state['R'],
    warned: warn.mock.calls.map((c) => String(c[0])).join('\n'),
  };
}

describe('completed op revert through Cloud Control (#8081)', () => {
  it('keeps the forward value of a refused write-only property: sent, recorded, warned', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, ReplicaSpecifications: FORWARD },
    });
    expect(run.update).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]['ReplicaSpecifications']).toEqual(FORWARD);
    expect(run.record?.properties?.['ReplicaSpecifications']).toEqual(FORWARD);
    expect(run.warned).toContain('ReplicaSpecifications is kept, not removed');
    expect(run.warned).toContain('CloudFormation resets each replica region');
    expect(run.warned).not.toContain('us-west-2');
    expect(run.readCurrentState).not.toHaveBeenCalled();
  });

  it('an SDK route is handed the previous properties: reverted as recorded', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, ReplicaSpecifications: FORWARD },
      route: 'sdk',
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'ReplicaSpecifications')).toBe(false);
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('a write-only delete parameter (#7514) is reverted as recorded', async () => {
    const type = 'AWS::Athena::WorkGroup';
    const run = await runArm('revert', {
      type,
      restored: { Name: 'wg' },
      current: { Name: 'wg', RecursiveDeleteOption: true },
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'RecursiveDeleteOption')).toBe(false);
    expect(run.warned).not.toContain('kept, not removed');
  });
});

describe.each(['revert', 'revert-failed'] as const)('%s: versioned trust store (#8310)', (arm) => {
  const type = 'AWS::ElasticLoadBalancingV2::TrustStore';
  const bucket = { CaCertificatesBundleS3Bucket: 'test-bucket' };
  const key = { CaCertificatesBundleS3Key: 'False' };
  const version = 'CaCertificatesBundleS3ObjectVersion';
  const pinned = { ...bucket, ...key, [version]: 'pinned' };

  it.each([
    { restored: { ...bucket, ...key }, keep: false },
    { restored: bucket, keep: true },
    { restored: key, keep: true },
  ])('checks the source on the restored side $restored', async ({ restored, keep }) => {
    const run = await runArm(arm, {
      type,
      restored,
      current: arm === 'revert' ? pinned : restored,
      attempted: arm === 'revert-failed' ? pinned : undefined,
    });
    // #8040 also keeps a missing bucket or key on completed updates. A failed
    // update has no confirmed write-only value to copy, so it warns instead.
    const expected = keep && arm === 'revert' ? pinned : restored;
    expect(run.warned.includes(version)).toBe(keep);
    expect(run.update.mock.calls[0]![3]).toEqual(expected);
    expect(run.record?.properties).toEqual(expected);
  });
});

describe('completed op revert: what is not kept (#8081)', () => {
  it('a restored record holding the property is reverted to ITS value, not the forward one', async () => {
    const old = [{ Region: 'us-west-2', ReadCapacityUnits: 5 }];
    const run = await runArm('revert', {
      restored: { ...BASE, ReplicaSpecifications: old },
      current: { ...BASE, ReplicaSpecifications: FORWARD },
    });
    expect(run.update.mock.calls[0]![3]['ReplicaSpecifications']).toEqual(old);
    expect(run.record?.properties?.['ReplicaSpecifications']).toEqual(old);
    expect(run.warned).not.toContain('kept, not removed');
  });

  it.each([[[]], [null]])('a forward value holding nothing (%j) is not kept', async (value) => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, ReplicaSpecifications: value },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'ReplicaSpecifications')).toBe(false);
    expect(run.warned).not.toContain('ReplicaSpecifications');
  });
});

describe('a #8040 reset row moved to this ledger keeps its verdict on rollback (#8081)', () => {
  it('LaunchTemplate VersionDescription, a measured no-op, is reverted as recorded on either route', () => {
    const type = 'AWS::EC2::LaunchTemplate';
    const removedFrom = { VersionDescription: 'v2' };
    expect(classifyCcRemovals(type, {}, removedFrom, undefined, [], true).keep).toEqual([]);
    expect(classifyCcRemovals(type, {}, removedFrom, undefined, [], false).keep).toEqual([]);
  });

  it('an unmeasured write-only key of the same type is kept via Cloud Control', () => {
    const type = 'AWS::ElastiCache::ReplicationGroup';
    const removedFrom = { NotificationTopicArn: 'arn:aws:sns:us-east-1:123456789012:t' };
    expect(classifyCcRemovals(type, {}, removedFrom, undefined, [], true).keep).toEqual([
      'NotificationTopicArn',
    ]);
  });
});

describe("the write-only arm keeps #8039's secret gates (#8081)", () => {
  const TOKEN = 'AWS::ElastiCache::ReplicationGroup';
  it.each([
    ['a dynamic reference', '{{resolve:secretsmanager:s:SecretString:t}}', []],
    ['a mask', '***', []],
    ['a NoEcho-marked leaf', 'plain', [{ noEchoLeaves: [['AuthToken']] }]],
    ['a secret-derived leaf', 'plain', [{ derivedSecretLeaves: [['AuthToken']] }]],
  ])('%s is never copied', (_label, value, markers) => {
    const out = classifyCcRemovals(
      TOKEN,
      {},
      { AuthToken: value },
      new Map(),
      markers as never,
      true
    );
    expect(out.keep).not.toContain('AuthToken');
    expect(out.secret).toContain('AuthToken');
  });

  it('a masked forward value is not copied on the completed arm, and warned', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, ReplicaSpecifications: ['***'] },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'ReplicaSpecifications')).toBe(false);
    expect(run.warned).toContain('AWS may keep the ReplicaSpecifications');
    expect(run.warned).not.toContain('kept, not removed');
  });
});

describe('failed op revert through Cloud Control (#8081)', () => {
  it('an SDK route warns nothing about a write-only removal', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      attempted: { ...BASE, ReplicaSpecifications: FORWARD },
      route: 'sdk',
    });
    expect(run.warned).not.toContain('ReplicaSpecifications');
  });

  it('warns that AWS may keep the write-only value, never sends the attempted one, reads nothing first', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      attempted: { ...BASE, ReplicaSpecifications: FORWARD },
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'ReplicaSpecifications')).toBe(false);
    expect(Object.hasOwn(run.record?.properties ?? {}, 'ReplicaSpecifications')).toBe(false);
    expect(run.warned).toContain('AWS may keep the ReplicaSpecifications');
    expect(run.warned).toContain('Cloud Control never reads a write-only value back');
    expect(readsBeforeUpdate(run)).toBe(0);
  });
});

describe("the keep's selection covers every refused write-only row (#8081)", () => {
  it('counts a row exactly when the deploy refuses its removal, and only via Cloud Control', () => {
    const wrong: string[] = [];
    let refused = 0;
    for (const [type, paths] of WRITE_ONLY_PATHS_SNAPSHOT) {
      for (const property of new Set(paths.map((p) => p[0]!))) {
        const byLedger =
          ccWriteOnlyRemovalLedgerOwns(type, property) &&
          decideCcWriteOnlyRemoval(type, property).refused;
        if (byLedger) refused++;
        // A required key the top-level pre-flight decides is kept too (#8100).
        const expected = byLedger || topLevelRequiredDecides(type, property);
        const viaCc = classifyCcRemovals(type, {}, { [property]: 'v' }, new Map(), [], true);
        if (viaCc.keep.includes(property) !== expected) wrong.push(`${type}.${property}`);
        const viaSdk = classifyCcRemovals(type, {}, { [property]: 'v' }, new Map(), [], false);
        if (viaSdk.keep.length > 0) wrong.push(`${type}.${property} (sdk)`);
      }
    }
    expect(refused).toBeGreaterThanOrEqual(500);
    expect(wrong).toEqual([]);
  });
});
