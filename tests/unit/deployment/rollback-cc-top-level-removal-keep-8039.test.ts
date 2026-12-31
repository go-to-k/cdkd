/**
 * go-to-k/cdkd#8039: a rollback revert toward a record WITHOUT a
 * `refuse-cfn-fails` property of `CC_TOP_LEVEL_REMOVALS` keeps the value AWS
 * holds instead of sending a removal AWS ignores, and records it.
 *
 * Both in-place revert arms: the completed op's `revert` (automatic rollback
 * and `cdkd rollback`) takes the value its forward record holds with no AWS
 * call; `--revert-failed`'s `revert-failed-update` reads the resource back,
 * since its attempted bag may never have reached AWS. The class is driven
 * over every `refuse-cfn-fails` row of the table, so a new row is covered.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  ccRemovalsAwsKeeps,
  classifyCcRemovals,
  keepLiveCcRemovals,
  keepRecordedCcRemovals,
  keptRemovalWarning,
  refuseKeptPlaintextSecrets,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  refusesRemoval,
  topLevelRequiredDecides,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import { snapshotWriteOnlyTopLevelKeys } from '../../../src/provisioning/cc-write-only-removals.js';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';

// The readback's throttle retry runs for real, with no backoff sleep.
guardReadRetryDelays.sleep = async () => undefined;
import type { ResourceState } from '../../../src/types/state.js';


vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ASSOC = 'AWS::VpcLattice::ServiceNetworkVpcAssociation';
const SG_FORWARD = 'sg-0forward00000000';
const SG_LIVE = 'sg-0live0000000000';

/**
 * Every refusal (type, property) of the shipped table (`refusesRemoval`, #8169). A row refused by
 * the recorded VALUE itself cannot take these cases' stand-in values: `cc-removal-end-states-8876`.
 */
const REFUSE_ROWS: Array<[string, string]> = [...CC_TOP_LEVEL_REMOVALS].flatMap(
  ([type, rows]) =>
    Object.entries(rows)
      .filter(([, m]) => refusesRemoval(m) && m.onlyWhileRecordedMember === undefined)
      .map(([property]): [string, string] => [type, property])
);

/**
 * The bag every per-row case starts from: the siblings a row refused only
 * beside them (`onlyWhileDeclared`, #8040) or beside a sibling's member
 * (`onlyWhileMemberDeclared`, #8673) needs, or the sibling value it is refused
 * for (`onlyWhileSiblingValue`), held on every side.
 */
function baseBag(type: string, property: string): Record<string, unknown> {
  const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
  const siblings = row?.onlyWhileDeclared ?? [];
  const nested = row?.onlyWhileMemberDeclared;
  const byValue = row?.onlyWhileSiblingValue;
  return {
    VpcIdentifier: 'vpc-1',
    ...Object.fromEntries(siblings.map((s) => [s, 's'])),
    ...(nested ? { [nested.property]: { [nested.member]: 's' } } : {}),
    ...(byValue ? { [byValue.property]: byValue.values[0] } : {}),
  };
}

/** Refused rows whose name looks secret but names no key material. */
const NOT_KEY_MATERIAL = new Set([
  'AWS::ApiGatewayV2::RouteResponse RouteResponseKey',
  // A boolean switch for the RDS-managed master password, not the password.
  'AWS::RDS::DBCluster ManageMasterUserPassword',
  'AWS::RDS::DBInstance ManageMasterUserPassword',
  // The S3 object key of a trust store's CA certificate bundle.
  'AWS::ElasticLoadBalancingV2::TrustStore CaCertificatesBundleS3Key',
  // The ARNs of the associated secrets, not their values.
  'AWS::MSK::BatchScramSecret SecretArnList',
  // The ARN of the Active Directory secret, not its value.
  'AWS::RDS::DBInstance DomainAuthSecretArn',
  // The ARN of a KMS key.
  'AWS::CustomerProfiles::DomainObjectType EncryptionKey',
]);

function makeLogger() {
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return { logger, warn };
}

function res(type: string, properties: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'arn:aws:vpc-lattice:us-east-1:123456789012:servicenetworkvpcassociation/snva-1',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties,
    attributes: {},
    dependencies: [],
  };
}

interface ArmRun {
  update: ReturnType<typeof vi.fn>;
  readCurrentState: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  record: ResourceState | undefined;
}

/** Reads made before the revert was sent. One after it looks for what the failed deploy left (go-to-k/cdkd#9067). */
const readsBeforeUpdate = (run: { readCurrentState: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }): number => {
  const sent = run.update.mock.invocationCallOrder[0] ?? Infinity;
  return run.readCurrentState.mock.invocationCallOrder.filter((order) => order < sent).length;
};

async function runArm(
  arm: 'revert' | 'revert-failed',
  {
    type = ASSOC,
    restored,
    current,
    attempted,
    live = async () => undefined,
    failures = 0,
    currentExtra = {},
    revertVia = 'cc-api',
  }: {
    type?: string;
    restored: Record<string, unknown>;
    current: Record<string, unknown>;
    attempted?: Record<string, unknown>;
    live?: () => Promise<unknown>;
    failures?: number;
    currentExtra?: Partial<ResourceState>;
    revertVia?: 'cc-api' | 'sdk';
  }
): Promise<ArmRun> {
  const update = vi.fn().mockResolvedValue({ physicalId: res(type, {}).physicalId });
  const readCurrentState = vi.fn(live);
  const { logger, warn } = makeLogger();
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({
        provider: { update, readCurrentState },
        provisionedBy: revertVia,
      }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'Assoc',
    changeType: 'UPDATE',
    resourceType: type,
    physicalId: res(type, {}).physicalId,
    provisionedBy: 'cc-api',
    previousState: res(type, restored),
    ...(attempted !== undefined && { attemptedProperties: attempted }),
  };
  const state: Record<string, ResourceState> = {
    Assoc: { ...res(type, current), ...currentExtra },
  };
  const outcome =
    arm === 'revert'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
  expect(outcome.failures).toBe(failures);
  return { update, readCurrentState, warn, record: state['Assoc'] };
}

it.each(['revert', 'revert-failed'] as const)(
  '%s distinguishes copied EnabledMfas from an unchanged factor (#8326)',
  async (arm) => {
    const methods = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    for (const copied of [true, false]) {
      const run = await runArm(arm, {
        type: 'AWS::Cognito::UserPool',
        restored: copied ? {} : methods,
        current: { ...methods, UserPoolTags: { stage: 'changed' } },
        attempted: { ...methods, UserPoolTags: { stage: 'changed' } },
        live: async () => methods,
      });
      const [, , , desired, , context] = run.update.mock.calls[0]!;
      // Failed attempts have no confirmed write-only value to copy.
      const held = copied && arm === 'revert';
      expect(desired).toEqual(copied && !held ? {} : methods);
      expect(context.replayKeptProperties).toEqual(held ? new Set(['EnabledMfas']) : undefined);
    }
  }
);

function warned(run: ArmRun): string {
  return run.warn.mock.calls.map((c) => String(c[0])).join('\n');
}

describe('ccRemovalsAwsKeeps (#8039)', () => {
  const table: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>> = new Map([
    [
      'AWS::Test::T',
      {
        Refused: { verdict: 'refuse-cfn-fails', measuredOn: '2026-12-11', evidence: '#x' },
        Kept: { verdict: 'kept-cfn-parity', measuredOn: '2026-12-11', evidence: '#x' },
        Reset: { verdict: 'reset', measuredOn: '2026-12-11', evidence: '#x' },
      },
    ],
  ]);

  it('counts only a refuse row the restored bag lacks while the other side holds a value', () => {
    const removedFrom = { Refused: ['a'], Kept: ['b'], Reset: ['c'] };
    expect(ccRemovalsAwsKeeps('AWS::Test::T', {}, removedFrom, table)).toEqual(['Refused']);
    expect(ccRemovalsAwsKeeps('AWS::Test::T', { Refused: ['z'] }, removedFrom, table)).toEqual([]);
    // A declared empty list is not a removal (the deploy does not refuse it either).
    expect(ccRemovalsAwsKeeps('AWS::Test::T', { Refused: [] }, removedFrom, table)).toEqual([]);
    for (const nothing of [undefined, null, []]) {
      expect(ccRemovalsAwsKeeps('AWS::Test::T', {}, { Refused: nothing }, table)).toEqual([]);
    }
    expect(ccRemovalsAwsKeeps('AWS::Other::T', {}, removedFrom, table)).toEqual([]);
    expect(ccRemovalsAwsKeeps('AWS::Test::T', {}, undefined, table)).toEqual([]);
  });

  it.each(['revert', 'revert-failed'] as const)('%s clears tags on a room with no settings (#8040)', async (arm) => {
    const tagged = { Tags: [{ Key: 'k', Value: 'v' }] };
    const run = await runArm(arm, {
      type: 'AWS::IVSChat::Room',
      restored: {},
      current: arm === 'revert' ? tagged : {},
      attempted: tagged,
      live: async () => tagged,
    });
    expect(run.update).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]).not.toHaveProperty('Tags');
    expect(run.record?.properties).not.toHaveProperty('Tags');
    expect(warned(run)).not.toContain('Tags is kept');
  });

  it('judges a sibling-conditioned row against the restored record (#8040)', () => {
    const conditioned: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>> = new Map([
      [
        'AWS::Test::T',
        {
          Beside: {
            verdict: 'refuse-cfn-fails',
            measuredOn: '2026-12-11',
            evidence: '#x',
            onlyWhileDeclared: ['A'],
          },
          Without: {
            verdict: 'refuse-cfn-fails',
            measuredOn: '2026-12-11',
            evidence: '#x',
            onlyWhileUndeclared: ['A'],
          },
        },
      ],
    ]);
    const removedFrom = { Beside: ['b'], Without: ['w'], A: 'a' };
    expect(ccRemovalsAwsKeeps('AWS::Test::T', { A: 'a' }, removedFrom, conditioned)).toEqual([
      'Beside',
    ]);
    expect(ccRemovalsAwsKeeps('AWS::Test::T', {}, removedFrom, conditioned)).toEqual(['Without']);
    expect(ccRemovalsAwsKeeps('AWS::Test::T', { A: null }, removedFrom, conditioned)).toEqual([
      'Without',
    ]);
  });

  it('a secret reference or a mask anywhere in the value is never copied', () => {
    for (const value of [
      ['{{resolve:secretsmanager:s:SecretString:k}}'],
      [{ Nested: 'x{{resolve:ssm-secure:p}}' }],
      ['arn:***'],
    ]) {
      expect(classifyCcRemovals('AWS::Test::T', {}, { Refused: value }, table)).toEqual({
        keep: [],
        secret: ['Refused'],
        readbackOmitted: [],
        unproven: [],
        settingsLeft: [],
        readOnlyProven: {},
        readOnlyCandidates: [],
        readOnlyUnchecked: {},
      });
    }
    expect(classifyCcRemovals('AWS::Test::T', {}, { Refused: ['sg-1'] }, table)).toEqual({
      keep: ['Refused'],
      secret: [],
      readbackOmitted: [],
      unproven: [],
      settingsLeft: [],
      readOnlyProven: {},
      readOnlyCandidates: [],
      readOnlyUnchecked: {},
    });
  });

  it('the warning names the property, the cause and the next step from the row', () => {
    const text = keptRemovalWarning('Assoc', ASSOC, 'SecurityGroupIds');
    const row = CC_TOP_LEVEL_REMOVALS.get(ASSOC)!['SecurityGroupIds']!;
    expect(text).toContain('SecurityGroupIds is kept, not removed');
    expect(text).toContain(row.cause!);
    expect(text).toContain(row.nextStep!);
  });
});

it.each(['revert', 'revert-failed'] as const)('%s uses the actual Archive replay route (#8040)', async (arm) => {
  const forward = { Description: 'forward' };
  for (const revertVia of ['sdk', 'cc-api'] as const) {
    const run = await runArm(arm, {
      type: 'AWS::Events::Archive',
      revertVia,
      restored: {},
      current: arm === 'revert' ? forward : {},
      attempted: forward,
      live: async () => forward,
    });
    const expected = revertVia === 'sdk' ? {} : forward;
    expect(run.update.mock.calls[0]![3]).toEqual(expected);
    expect(run.record?.properties).toEqual(expected);
    if (revertVia === 'sdk') {
      expect(warned(run)).not.toContain('Description is kept');
    } else {
      expect(warned(run)).toContain('Description is kept');
      expect(warned(run)).toContain('Cloud Control');
    }
  }
});

it('judges CIDR additions and removals in the rollback direction (#8040)', () => {
  const type = 'AWS::EC2::TransitGateway';
  const property = 'DefaultRouteTableAssociation';
  const a = '10.29.0.0/24';
  const b = '10.30.0.0/24';
  const classify = (current: string[], restored: string[]) =>
    classifyCcRemovals(type, { TransitGatewayCidrBlocks: restored }, {
      [property]: 'disable', TransitGatewayCidrBlocks: current,
    }, CC_TOP_LEVEL_REMOVALS, [], true).keep;
  expect(classify([], [a])).toEqual([]);
  expect(classify([a], [])).toEqual([]);
  expect(classify([a], [b])).toEqual([]);
  expect(classify([a, b], [b, a])).toEqual([property]);
});

it.each([
  ['AWS::FSx::DataRepositoryAssociation', 'ImportedFileChunkSize', 'S3'],
  ['AWS::OpenSearchServerless::SecurityConfig', 'Description', 'SamlOptions'],
])('%s %s: an equal %s from a separately parsed record is unchanged (#8040)', (type, property, sibling) => {
  const classify = (restored: unknown) =>
    classifyCcRemovals(type, { [sibling]: restored }, { [property]: 'v', [sibling]: { a: ['x'] } }).keep;
  expect(classify({ a: ['x'] })).toEqual([property]);
  expect(classify({ a: ['y'] })).toEqual([]);
});

it('keeps the last archive setting only on a Cloud Control revert (#8040)', () => {
  const type = 'AWS::Events::Archive';
  for (const property of ['Description', 'EventPattern', 'RetentionDays']) {
    const classify = (viaCc: boolean, restored = {}) =>
      classifyCcRemovals(type, restored, { [property]: 'value' }, CC_TOP_LEVEL_REMOVALS, [], viaCc).keep;
    expect(classify(false)).toEqual([]);
    expect(classify(true)).toEqual([property]);
    expect(classify(true, { [property]: null })).toEqual([property]);
    expect(classify(true, { [property === 'Description' ? 'RetentionDays' : 'Description']: 1 })).toEqual([]);
  }
});

describe.each(REFUSE_ROWS)('rollback revert of %s %s (#8039)', (type, property) => {
  const base = baseBag(type, property);
  it('the table has at least one refuse row (the population is not empty)', () => {
    expect(REFUSE_ROWS.length).toBeGreaterThan(0);
  });

  it('sanity: the row names no secret-looking property', () => {
    // Not the guarantee: secrecy is provenance, gated by the record markers
    // and the op mask (see the marker and mask cases below).
    if (NOT_KEY_MATERIAL.has(`${type} ${property}`)) return;
    expect(property).not.toMatch(/password|secret|token|credential|key$/i);
  });

  it.each(['noEchoLeaves', 'derivedSecretLeaves', 'observedMaskedLeaves'] as const)(
    'a property the record marks in %s is never copied from a readback',
    async (field) => {
      const provider = {
        readCurrentState: vi.fn(async () => ({ ...base, [property]: [SG_LIVE] })),
      };
      const warns: string[] = [];
      const restored = res(type, { ...base });
      const current = { ...res(type, { ...base }), [field]: [[property]] };
      const out = await keepLiveCcRemovals(
        provider as never,
        { logicalId: 'Assoc', resourceType: type, revertVia: 'cc-api' },
        current.physicalId,
        restored,
        {
          removedFrom: { ...base, [property]: [SG_FORWARD] },
          current,
          warn: (m) => warns.push(m),
        }
      );
      expect(provider.readCurrentState).not.toHaveBeenCalled();
      expect(out).toBe(restored);
      expect(warns.join('\n')).toContain(`AWS may keep the ${property}`);
      // The completed arm reads the same markers.
      const kept = keepRecordedCcRemovals({
        viaCloudControl: true,
        logicalId: 'Assoc',
        resourceType: type,
        restored,
        current: { ...current, properties: { [property]: [SG_FORWARD] } },
        warn: () => undefined,
      });
      expect(kept).toBe(restored);
    }
  );

  it('a readback the op mask changes is never copied', async () => {
    const warns: string[] = [];
    const restored = res(type, { ...base });
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => ({ [property]: [SG_LIVE] }) } as never,
      { logicalId: 'Assoc', resourceType: type, revertVia: 'cc-api' },
      restored.physicalId,
      restored,
      {
        removedFrom: { ...base, [property]: [SG_FORWARD] },
        mask: (text) => text.replaceAll(SG_LIVE, '***'),
        warn: (m) => warns.push(m),
      }
    );
    expect(out).toBe(restored);
    expect(warns.join('\n')).toContain(`AWS may keep the ${property}`);
    expect(warns.join('\n')).not.toContain(SG_LIVE);
  });

  it('a provider answering null is unanswered: warned, nothing copied', async () => {
    const warns: string[] = [];
    const held: string[] = [];
    const restored = res(type, { ...base });
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => null } as never,
      { logicalId: 'Assoc', resourceType: type, revertVia: 'cc-api' },
      restored.physicalId,
      restored,
      { removedFrom: { ...base, [property]: [SG_FORWARD] }, warn: (m) => warns.push(m), held }
    );
    expect(out).toBe(restored);
    expect(held).toEqual([]);
    expect(warns.join('\n')).toContain('could not be read back');
  });

  it('a kept value the full masker changes fails the op (masker filled after the keep)', async () => {
    const held: string[] = [];
    const restored = res(type, { ...base });
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => ({ [property]: [SG_LIVE] }) } as never,
      { logicalId: 'Assoc', resourceType: type, revertVia: 'cc-api' },
      restored.physicalId,
      restored,
      { removedFrom: { ...base, [property]: [SG_FORWARD] }, mask: (t) => t, warn: () => undefined, held }
    );
    expect(held).toEqual([property]);
    const full = (text: string) => text.replaceAll(SG_LIVE, '***');
    expect(() => refuseKeptPlaintextSecrets(out.properties, held, full, 'Assoc')).toThrow(
      /Rollback refused for Assoc/
    );
    expect(() => refuseKeptPlaintextSecrets(out.properties, held, full, 'Assoc')).not.toThrow(
      new RegExp(SG_LIVE)
    );
    expect(() => refuseKeptPlaintextSecrets(out.properties, held, (t) => t, 'Assoc')).not.toThrow();
  });

  describe('completed op (revert)', () => {
    it('keeps the value the forward record holds: no removal sent, recorded, warned', async () => {
      const run = await runArm('revert', {
        type,
        restored: { ...base },
        current: { ...base, [property]: [SG_FORWARD] },
      });
      expect(run.update).toHaveBeenCalledTimes(1);
      const [, , , desired, previous] = run.update.mock.calls[0]!;
      expect(desired[property]).toEqual([SG_FORWARD]);
      expect(previous[property]).toEqual([SG_FORWARD]);
      expect(run.record?.properties?.[property]).toEqual([SG_FORWARD]);
      expect(warned(run)).toContain(`${property} is kept, not removed`);
      expect(warned(run)).not.toContain(SG_FORWARD);
      // The value is the forward record's: no AWS read on this arm.
      expect(run.readCurrentState).not.toHaveBeenCalled();
    });

    // A reference on the forward record is covered at `classifyCcRemovals`
    // below: this harness has no secret resolver, so its replay fails earlier.
    it.each([['a mask', '***']])('a forward value holding %s is not copied, and warned', async (_label, value) => {
      const run = await runArm('revert', {
        type,
        restored: { ...base },
        current: { ...base, [property]: [value] },
      });
      expect(Object.hasOwn(run.update.mock.calls[0]![3], property)).toBe(false);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).toContain(`AWS may keep the ${property}`);
      expect(warned(run)).not.toContain('kept, not removed');
    });

    it('a restored record holding the property is reverted as recorded', async () => {
      const run = await runArm('revert', {
        type,
        restored: { ...base, [property]: ['sg-0old'] },
        current: { ...base, [property]: [SG_FORWARD] },
      });
      expect(run.update.mock.calls[0]![3][property]).toEqual(['sg-0old']);
      expect(run.record?.properties?.[property]).toEqual(['sg-0old']);
      expect(warned(run)).not.toContain('kept, not removed');
    });

    it('nothing to remove: nothing kept', async () => {
      // A removed sibling no ledger keeps: not write-only (the #8081 keep
      // rightly keeps Glue CustomEntityType `Tags`).
      const sibling = ['Tags', 'ContextWords', 'Description'].find(
        (key) => key !== property && !snapshotWriteOnlyTopLevelKeys(type).has(key) &&
          CC_TOP_LEVEL_REMOVALS.get(type)?.[key] === undefined
      );
      expect(sibling, type).toBeDefined();
      const run = await runArm('revert', {
        type,
        restored: { ...base },
        current: { ...base, [sibling!]: [{ Key: 'k', Value: 'v' }] },
      });
      expect(Object.hasOwn(run.update.mock.calls[0]![3], property)).toBe(false);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).not.toContain('kept, not removed');
    });
  });

  describe('failed op (revert-failed)', () => {
    it('keeps the value AWS reads back, not the attempted one', async () => {
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live: async () => ({ ...base, [property]: [SG_LIVE] }),
      });
      expect(run.readCurrentState).toHaveBeenCalledTimes(1);
      expect(run.update.mock.calls[0]![3][property]).toEqual([SG_LIVE]);
      expect(run.update.mock.calls[0]![5].replayKeptProperties).toEqual(new Set([property]));
      expect(run.record?.properties?.[property]).toEqual([SG_LIVE]);
      expect(warned(run)).toContain(`${property} is kept, not removed`);
      expect(warned(run)).not.toContain(SG_LIVE);
    });

    it('the arm hands the addressed record to the marker gate', async () => {
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        currentExtra: { observedMaskedLeaves: [[property]] },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live: async () => ({ ...base, [property]: [SG_LIVE] }),
      });
      expect(readsBeforeUpdate(run)).toBe(0);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).toContain(`AWS may keep the ${property}`);
    });

    it('a throttled readback is asked again (#7269)', async () => {
      let calls = 0;
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live: async () => {
          calls++;
          if (calls === 1) {
            throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
          }
          return { ...base, [property]: [SG_LIVE] };
        },
      });
      expect(run.readCurrentState).toHaveBeenCalledTimes(2);
      expect(run.record?.properties?.[property]).toEqual([SG_LIVE]);
    });

    it('a secret-shaped attempted value is never read into the record', async () => {
      const ref = 'arn:***';
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        attempted: { ...base, [property]: [ref] },
        live: async () => ({ ...base, [property]: [SG_LIVE] }),
      });
      expect(readsBeforeUpdate(run)).toBe(0);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).toContain(`AWS may keep the ${property}`);
      expect(warned(run)).not.toContain(SG_LIVE);
    });

    it('a revert refused after the readback prints no kept warning', async () => {
      // A masked restored record is refused (#2274) after the readback.
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base, Other: '***' },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live: async () => ({ ...base, [property]: [SG_LIVE] }),
        failures: 1,
      });
      expect(run.update).not.toHaveBeenCalled();
      expect(warned(run)).not.toContain('kept, not removed');
    });

    it('AWS does not hold it: the attempted value is never sent', async () => {
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live: async () => ({ ...base }),
      });
      expect(readsBeforeUpdate(run)).toBe(1);
      expect(Object.hasOwn(run.update.mock.calls[0]![3], property)).toBe(false);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).not.toContain(property);
    });

    it.each([
      ['throws', async () => Promise.reject(new Error('AccessDenied'))],
      [
        'stays throttled',
        async () => Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })),
      ],
      ['answers not found', async () => RESOURCE_NOT_FOUND],
      ['answers nothing', async () => undefined],
    ])('a read that %s keeps the recorded revert and warns', async (_label, live) => {
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
        live,
      });
      expect(Object.hasOwn(run.update.mock.calls[0]![3], property)).toBe(false);
      expect(Object.hasOwn(run.record?.properties ?? {}, property)).toBe(false);
      expect(warned(run)).toContain(`AWS may keep the ${property}`);
      expect(warned(run)).not.toContain(SG_FORWARD);
    });

    it('no refuse row in play: AWS is not read', async () => {
      const run = await runArm('revert-failed', {
        type,
        restored: { ...base, [property]: ['sg-0old'] },
        current: { ...base },
        attempted: { ...base, [property]: [SG_FORWARD] },
      });
      expect(run.readCurrentState).not.toHaveBeenCalled();
      expect(run.update.mock.calls[0]![3][property]).toEqual(['sg-0old']);
    });
  });
});

describe('a required property the top-level pre-flight decides is kept like a refused row (#8100)', () => {
  // The Cloud Control types, and per type the properties the pre-flight
  // refuses to see missing: the folded `requiredProperty` rows' class.
  const tier2 = (
    JSON.parse(
      readFileSync(join(resolve(__dirname, '../../..'), 'docs/_generated/provider-coverage.json'), 'utf8')
    ) as { tier2: unknown[] }
  ).tier2.map((t) => (typeof t === 'string' ? t : (t as { type: string }).type));
  const decided: Array<[string, string]> = tier2.flatMap((type) =>
    (findTopLevelRequiredViolation(type, {}, undefined)?.missing ?? []).map(
      (property): [string, string] => [type, property]
    )
  );

  it('keeps every one on a revert through Cloud Control toward a record without it', () => {
    // A literal floor, not read from the gate (3,277 on 2026-12-12).
    expect(decided.length).toBeGreaterThanOrEqual(3277);
    const wrong: string[] = [];
    for (const [type, property] of decided) {
      const removedFrom = { [property]: ['v'] };
      if (!topLevelRequiredDecides(type, property)) wrong.push(`${type} ${property}: predicate`);
      const viaCc = classifyCcRemovals(type, {}, removedFrom, CC_TOP_LEVEL_REMOVALS, [], true);
      if (!viaCc.keep.includes(property)) wrong.push(`${type} ${property}: not kept`);
      const held = classifyCcRemovals(type, { [property]: ['r'] }, removedFrom, CC_TOP_LEVEL_REMOVALS, [], true);
      if (held.keep.includes(property)) wrong.push(`${type} ${property}: kept although restored holds it`);
      const empty = classifyCcRemovals(type, {}, { [property]: [] }, CC_TOP_LEVEL_REMOVALS, [], true);
      if (empty.keep.includes(property)) wrong.push(`${type} ${property}: kept an empty value`);
    }
    expect(wrong).toEqual([]);
  });

  it('warns, never drops silently, for a write-only one on a failed op\'s revert', async () => {
    const writeOnly = decided.filter(([type, property]) =>
      snapshotWriteOnlyTopLevelKeys(type).has(property)
    );
    // 69 on 2026-12-12 (a literal, not read from the gate).
    expect(writeOnly.length).toBeGreaterThanOrEqual(69);
    const wrong: string[] = [];
    for (const [type, property] of writeOnly) {
      const warns: string[] = [];
      const read = vi.fn(async () => ({}));
      const restored = {
        physicalId: 'p',
        resourceType: type,
        properties: {},
        attributes: {},
        dependencies: [],
      } as ResourceState;
      const out = await keepLiveCcRemovals(
        { readCurrentState: read } as never,
        { logicalId: 'R', resourceType: type, revertVia: 'cc-api' },
        'p',
        restored,
        { removedFrom: { [property]: 'v' }, warn: (m) => warns.push(m) }
      );
      if (out !== restored) wrong.push(`${type} ${property}: restored changed`);
      if (read.mock.calls.length !== 0) wrong.push(`${type} ${property}: read back`);
      if (warns.length !== 1 || !warns[0]!.includes(`AWS may keep the ${property}`)) {
        wrong.push(`${type} ${property}: ${warns.length} warnings`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('keeps nothing on an SDK revert, and sorts a secret-shaped value as secret', () => {
    const type = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    expect(CC_TOP_LEVEL_REMOVALS.get(type)?.['Actions']).toBeUndefined();
    expect(classifyCcRemovals(type, {}, { Actions: ['a'] }, CC_TOP_LEVEL_REMOVALS, [], false)).toEqual({
      keep: [],
      secret: [],
      readbackOmitted: [],
      unproven: [],
      settingsLeft: [],
      readOnlyProven: {},
      readOnlyCandidates: [],
      readOnlyUnchecked: {},
    });
    expect(
      classifyCcRemovals(type, {}, { Actions: ['{{resolve:secretsmanager:s}}'] }, CC_TOP_LEVEL_REMOVALS, [], true)
    ).toEqual({ keep: [], secret: ['Actions'], readbackOmitted: [], unproven: [], settingsLeft: [], readOnlyProven: {}, readOnlyCandidates: [], readOnlyUnchecked: {} });
  });

  it("restores the forward record's value on a completed op's revert, warning with the required cause", () => {
    const type = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    const warn = vi.fn();
    const record = (properties: Record<string, unknown>): ResourceState =>
      ({ physicalId: 'p', resourceType: type, properties, attributes: {}, dependencies: [] }) as ResourceState;
    const restored = keepRecordedCcRemovals({
      logicalId: 'Rule',
      resourceType: type,
      restored: record({ ListenerArn: 'l', Priority: 1 }),
      current: record({ ListenerArn: 'l', Priority: 1, Actions: [{ Type: 'fixed-response' }] }),
      warn,
      viaCloudControl: true,
    });
    expect(restored.properties['Actions']).toEqual([{ Type: 'fixed-response' }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(
      'Actions is kept, not removed: Actions is a required property, so CloudFormation and Cloud Control both reject the update'
    );
    expect(warn.mock.calls[0]![0]).toContain('Instead: keep Actions in the template.');
    expect(warn.mock.calls[0]![0]).not.toContain('fixed-response');
    expect(keptRemovalWarning('Rule', type, 'Actions')).toBe(warn.mock.calls[0]![0]);
  });
});

describe('rollback revert toward a CodeBuild Fleet record without Tags (refuse-cc-cannot, go-to-k/cdkd#8169)', () => {
  const FLEET = 'AWS::CodeBuild::Fleet';
  const TAGS = [{ Key: 'team', Value: 'a' }];
  const BASE = { BaseCapacity: 1, ComputeType: 'BUILD_GENERAL1_SMALL', EnvironmentType: 'LINUX_CONTAINER' };

  it('the row is a refusal the keep path reads', () => {
    expect(refusesRemoval(CC_TOP_LEVEL_REMOVALS.get(FLEET)?.['Tags'])).toBe(true);
  });

  it('a completed op revert keeps the forward record’s tags instead of sending remove /Tags', () => {
    const warns: string[] = [];
    const restored = res(FLEET, { ...BASE });
    const kept = keepRecordedCcRemovals({
      logicalId: 'Fleet',
      resourceType: FLEET,
      restored,
      current: res(FLEET, { ...BASE, Tags: TAGS }),
      warn: (m) => warns.push(m),
    });
    expect(kept.properties['Tags']).toEqual(TAGS);
    expect(warns.join('\n')).toContain('Tags');
  });

  it('a completed op revert toward a record holding Tags: [] keeps the tags too (refusedWhenEmptied)', () => {
    const restored = res(FLEET, { ...BASE, Tags: [] });
    const kept = keepRecordedCcRemovals({
      logicalId: 'Fleet',
      resourceType: FLEET,
      restored,
      current: res(FLEET, { ...BASE, Tags: TAGS }),
      warn: () => undefined,
    });
    expect(kept.properties['Tags']).toEqual(TAGS);
  });

  it('a failed op revert toward a record holding Tags: [] keeps the tags AWS reads back', async () => {
    const restored = res(FLEET, { ...BASE, Tags: [] });
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => ({ ...BASE, Tags: TAGS }) } as never,
      { logicalId: 'Fleet', resourceType: FLEET },
      restored.physicalId,
      restored,
      { removedFrom: { ...BASE, Tags: TAGS }, warn: () => undefined }
    );
    expect(out.properties['Tags']).toEqual(TAGS);
  });

  it('an emptied list on a row without refusedWhenEmptied is sent as the record asks', () => {
    const table = new Map([
      [
        FLEET,
        {
          Tags: {
            verdict: 'refuse-cc-cannot' as const,
            measuredOn: '2026-12-12',
            evidence: '#8169',
            cause: 'c',
            nextStep: 'n',
          },
        },
      ],
    ]);
    expect(classifyCcRemovals(FLEET, { ...BASE, Tags: [] }, { ...BASE, Tags: TAGS }, table).keep).toEqual([]);
    expect(classifyCcRemovals(FLEET, { ...BASE }, { ...BASE, Tags: TAGS }, table).keep).toEqual(['Tags']);
  });

  it('a failed op revert keeps the tags AWS reads back', async () => {
    const warns: string[] = [];
    const restored = res(FLEET, { ...BASE });
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => ({ ...BASE, Tags: TAGS }) } as never,
      { logicalId: 'Fleet', resourceType: FLEET },
      restored.physicalId,
      restored,
      { removedFrom: { ...BASE, Tags: TAGS }, warn: (m) => warns.push(m) }
    );
    expect(out.properties['Tags']).toEqual(TAGS);
  });
});
