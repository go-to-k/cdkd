/**
 * go-to-k/cdkd#9781, the class behind #9350 and #9359: after a deploy removed a property and AWS
 * reports a default for it, `drift --revert` refused every later change of that property made
 * outside cdkd. It now sends the removal again, exactly as the deploy did.
 *
 * Generated over every property of every registered SDK provider with a read-back, so a new
 * provider or property is covered without a list: each one is resent, or left out for a reason
 * derived here from the source tables, and the update is prepared as the deploy prepares it.
 * The reasons read the ledger the source reads, so a wrong ledger row is caught only by the
 * providers' own keep lists and the named cases below.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import { CloudWatchLogsClient, DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  noteResentRemovals,
  resentRemovalUpdate,
  resentRemovalsOf,
} from '../../../src/cli/commands/drift/revert-resend-removal.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import { verifyRevertedStack } from '../../../src/cli/commands/drift/revert-verify.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { SERVICE_KEPT_ON_REMOVAL } from '../../../src/provisioning/providers/ecs/service-removal-keep.js';
import {
  AUTHORIZER_KEPT_ON_REMOVAL,
  STAGE_KEPT_ON_REMOVAL,
} from '../../../src/provisioning/providers/apigateway/removal-restore.js';
import { PIPE_KEPT_ON_REMOVAL } from '../../../src/provisioning/providers/pipes/removal-restore.js';
import { KEPT_ON_REMOVAL as DLM_KEPT } from '../../../src/provisioning/providers/dlm-lifecycle-policy/policy-fields.js';
import { KEPT_ON_REMOVAL as ELASTICACHE_KEPT } from '../../../src/provisioning/providers/elasticache/shared.js';
import {
  DOCDB_CLUSTER_KEPT_ON_REMOVAL,
  DOCDB_INSTANCE_KEPT_ON_REMOVAL,
} from '../../../src/provisioning/providers/docdb/shared.js';
import {
  CLUSTER_KEPT_ON_REMOVAL,
  INSTANCE_KEPT_ON_REMOVAL,
} from '../../../src/provisioning/providers/neptune/shared.js';
import { CFN_KEEPS_ON_REMOVAL as DBPROXY_KEPT } from '../../../src/provisioning/providers/rds-dbproxy/shared.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import { cachedCreateOnlyPropertyPaths } from '../../../src/provisioning/create-only-properties.js';
import { measuredUnsetRevertVerdict } from '../../../src/provisioning/unset-revert-verdicts.js';
import { isTagListKey } from '../../../src/cli/commands/drift/revert-merge.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const POPULATION: Array<[string, ResourceProvider, string[]]> = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk')
  .map((type): [string, ResourceProvider] => [type, registry.getProvider(type)])
  .filter(
    ([type, provider]) =>
      typeof provider.readCurrentState === 'function' && CREATE_ONLY_PATHS_SNAPSHOT.has(type)
  )
  .map(([type, provider]): [string, ResourceProvider, string[]] => {
    const handled = provider.handledProperties?.get(type);
    return [
      type,
      provider,
      (TOP_LEVEL_PROPERTIES.get(type) ?? []).filter((key) => handled?.has(key) ?? true),
    ];
  })
  .sort(([a], [b]) => a.localeCompare(b));

// The provider keeps these, or members of these blocks, by file system type.
const FSX_KEPT = [
  'FileSystemTypeVersion',
  'NetworkType',
  'StorageCapacity',
  'StorageType',
  'LustreConfiguration',
  'OntapConfiguration',
  'OpenZFSConfiguration',
  'WindowsConfiguration',
];

const SHOWN = 'the value the read right after the deploy showed';
const BY_HAND = 'a value set outside cdkd';

type Shape = string | { readonly [member: string]: Shape };
const shapeNode = (type: string, key: string): Shape | undefined =>
  (JSON.parse(PROPERTY_SCALAR_TYPES.get(type) ?? '{}') as Record<string, Shape>)[key];
/** A recorded value of the schema's shape. A document the schema does not describe is an object. */
const shownValue = (node: Shape | undefined): unknown => {
  if (typeof node === 'string') return SHOWN;
  if (node === undefined) return { Statement: SHOWN };
  if ('[]' in node) return [SHOWN];
  if ('{}' in node) return { manual: SHOWN };
  return Object.fromEntries(Object.entries(node).map(([k, member]) => [k, shownValue(member)]));
};
const namesEveryMember = (node: Shape | undefined): boolean =>
  typeof node === 'string' ||
  (node !== undefined &&
    !('[]' in node) &&
    !('{}' in node) &&
    Object.values(node).every(namesEveryMember));

function caseOf(type: string, keys: readonly string[], more: Partial<ResourceState> = {}) {
  const record: ResourceState = {
    physicalId: 'r',
    resourceType: type,
    properties: {},
    observedProperties: Object.fromEntries(
      keys.map((key) => [key, shownValue(shapeNode(type, key))])
    ),
    sdkRemovalShownKeys: [...keys],
    ...more,
  };
  const outcome = {
    kind: 'drifted',
    logicalId: 'R',
    resourceType: type,
    changes: keys.map((path) => ({ path, stateValue: SHOWN, awsValue: BY_HAND })),
    awsProperties: Object.fromEntries(keys.map((key) => [key, BY_HAND])),
    secrets: new Map(),
    maskedPaths: new Set<string>(),
    uncertifiedPaths: [],
    secretsIncomplete: false,
    notComparedCause: undefined,
  } as unknown as DriftedOutcome;
  return { record, outcome };
}

const resend = (type: string, provider: ResourceProvider, keys: readonly string[]) => {
  const { record, outcome } = caseOf(type, keys);
  return noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' });
};

it('a real provider clears the property on AWS from a resent removal', async () => {
  const send = vi.fn((command: unknown) =>
    Promise.resolve(
      command instanceof DescribeLogGroupsCommand
        ? { logGroups: [{ logGroupName: 'g', retentionInDays: 3 }] }
        : {}
    )
  );
  vi.spyOn(CloudWatchLogsClient.prototype, 'send').mockImplementation(send as never);
  try {
    const type = 'AWS::Logs::LogGroup';
    const provider = registry.getProvider(type);
    const live = { LogGroupName: 'g', RetentionInDays: 3 };
    const removal = resentRemovalUpdate(provider, type, { LogGroupName: 'g' }, live, [
      'RetentionInDays',
    ]);
    await provider.update('R', 'g', type, removal.properties, live, {
      desiredFromAwsReadback: true,
      removedProperties: removal.context.removedProperties,
    });
    const names = send.mock.calls.map(([command]) => (command as object).constructor.name);
    expect(names).toContain('DeleteRetentionPolicyCommand');
    expect(names).not.toContain('PutRetentionPolicyCommand');
  } finally {
    vi.restoreAllMocks();
  }
});

describe('a removed property changed outside cdkd is removed again (go-to-k/cdkd#9781)', () => {
  it('covers the registered SDK providers', () => {
    expect(POPULATION.length).toBeGreaterThanOrEqual(140);
    expect(POPULATION.reduce((n, [, , keys]) => n + keys.length, 0)).toBeGreaterThanOrEqual(1500);
  });

  it('resends a substantial part of the population', async () => {
    let resent = 0;
    for (const [type, provider, keys] of POPULATION) {
      resent += (await resend(type, provider, keys)).length;
    }
    expect(resent).toBeGreaterThanOrEqual(180);
  });

  it.each(POPULATION)('%s', async (type, provider, keys) => {
    const resent = await resend(type, provider, keys);
    const lookedUp = (await cachedCreateOnlyPropertyPaths(type)) ?? [];
    const leftOut = (key: string): string | undefined => {
      const names = (written: string): boolean =>
        written.split('/').some((part) => part.trim().split(/[.[]/, 1)[0] === key);
      const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[key];
      if (row === undefined) return 'an unmeasured removal';
      if (row.verdict === 'kept-cfn-parity') return 'kept by CloudFormation';
      if (row.verdict !== 'reset') return 'refused by CloudFormation';
      if (row.onlyWhileValue !== undefined || row.keptWhenAllowed) return 'reset for some values';
      if (!namesEveryMember(shapeNode(type, key))) return 'members another writer can add';
      if ([...lookedUp, ...CREATE_ONLY_PATHS_SNAPSHOT.get(type)!].some((path) => path[0] === key))
        return 'create-only';
      if (
        SIBLING_WRITE_PAIRS.some(
          (pair) => pair.verdict !== 'none' && pair.parent === type && names(pair.key)
        )
      )
        return 'another resource writes it';
      if (undeclaredGrantDriftKeys(type, {}).includes(key)) return 'an IAM grant';
      if (isTagListKey(key)) return 'a tag list';
      if (measuredUnsetRevertVerdict('sdk', type, key)?.verdict === 'irreversible')
        return 'measured irreversible';
      const handled = provider.removalHandledInUpdate?.get(type);
      if (
        handled !== undefined &&
        !handled.has(key) &&
        !provider.removalDefaults?.get(type)?.has(key)
      )
        return 'declared unhandled';
      return undefined;
    };
    expect(resent).toEqual(keys.filter((key) => leftOut(key) === undefined).sort());

    const live = Object.fromEntries(keys.map((key) => [key, BY_HAND]));
    for (const key of resent) {
      const { [key]: _removed, ...desired } = live;
      const update = resentRemovalUpdate(provider, type, desired, live, [key]);
      const deploy = prepareRemovalForUpdate(provider, type, desired, live);
      expect(update).toEqual(deploy);
      expect([...(update.context.removedProperties ?? [])]).toEqual([key]);
      expect(update.unhandled).toEqual([]);
      expect(Object.values(update.properties)).not.toContain(SHOWN);
    }
  });

  it.each([
    ['AWS::Logs::LogGroup', 'RetentionInDays'],
    ['AWS::Lambda::EventSourceMapping', 'MaximumBatchingWindowInSeconds'],
    ['AWS::ServiceDiscovery::Service', 'Description'],
  ])('resends the live cases: %s %s', async (type, key) => {
    expect(await resend(type, registry.getProvider(type), [key])).toEqual([key]);
  });

  it('passes only the resent key as removed when the sent bag lacks another live key too', () => {
    const type = 'AWS::Logs::LogGroup';
    const update = resentRemovalUpdate(
      registry.getProvider(type),
      type,
      { LogGroupName: 'g' },
      { LogGroupName: 'g', RetentionInDays: 3, KmsKeyId: 'k' },
      ['RetentionInDays']
    );
    expect([...(update.context.removedProperties ?? [])]).toEqual(['RetentionInDays']);
  });

  it('resends BillingMode only beside the capacity CloudFormation needs to reset it', async () => {
    const type = 'AWS::DynamoDB::Table';
    const provider = registry.getProvider(type);
    const note = (properties: Record<string, unknown>) => {
      const { record, outcome } = caseOf(type, ['BillingMode'], { properties });
      return noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' });
    };
    const ProvisionedThroughput = { ReadCapacityUnits: 1, WriteCapacityUnits: 1 };
    expect(await note({ ProvisionedThroughput })).toEqual(['BillingMode']);
    expect(await note({})).toEqual([]);
  });

  // An update would take these members away with the ones the deploy removed.
  it.each([
    ['a list', 'AWS::AutoScaling::AutoScalingGroup', 'TargetGroupARNs', ['tg-by-hand']],
    ['a map', 'AWS::ServiceDiscovery::Service', 'ServiceAttributes', { weight: '5' }],
    ['a map', 'AWS::ApiGateway::Stage', 'Variables', { manual: 'x' }],
    ['a map in a block', 'AWS::Lambda::Function', 'Environment', { Variables: { manual: 'x' } }],
    ['a policy document', 'AWS::KMS::Key', 'KeyPolicy', { Id: 'x', Statement: [{ Sid: 'theirs' }] }],
    [
      'a policy document as text in a block',
      'AWS::ECR::Repository',
      'LifecyclePolicy',
      { LifecyclePolicyText: '{"rules":[]}' },
    ],
    ['a policy document as text', 'AWS::KMS::Key', 'KeyPolicy', '{"Statement":[]}'],
  ])('refuses %s whose members the schema does not name: %s %s', async (_what, type, key, held) => {
    const { record, outcome } = caseOf(type, [key], { observedProperties: { [key]: held } });
    const provider = registry.getProvider(type);
    expect(await noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' })).toEqual([]);
  });

  it('does not take a dynamic reference in the baseline for a document', async () => {
    const type = 'AWS::ServiceDiscovery::Service';
    const { record, outcome } = caseOf(type, ['Description'], {
      observedProperties: { Description: '{{resolve:ssm:/p}}' },
    });
    const provider = registry.getProvider(type);
    expect(await noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' })).toEqual([
      'Description',
    ]);
  });

  it('resends a block whose every member the schema names', async () => {
    const type = 'AWS::Lambda::Function';
    const { record, outcome } = caseOf(type, ['TracingConfig'], {
      observedProperties: { TracingConfig: { Mode: 'PassThrough' } },
    });
    const provider = registry.getProvider(type);
    expect(await noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' })).toEqual([
      'TracingConfig',
    ]);
  });

  it.each([
    ['a runtime AWS keeps', 'AWS::Lambda::Function', 'Runtime', { Code: { S3Bucket: 'b' } }],
    ['a throughput its live mode needs', 'AWS::EFS::FileSystem', 'ProvisionedThroughputInMibps', {}],
    ['a stream mode', 'AWS::Kinesis::Stream', 'StreamModeDetails', {}],
  ])('refuses %s, whose removal is only sometimes allowed: %s %s', async (_w, type, key, properties) => {
    const { record, outcome } = caseOf(type, [key], { properties });
    const provider = registry.getProvider(type);
    expect(await noteResentRemovals(record, outcome, { provider, provisionedBy: 'sdk' })).toEqual([]);
  });

  // A provider keeps these when a template drops them, and clears them on a revert.
  it.each([
    ['AWS::ECS::Service', SERVICE_KEPT_ON_REMOVAL],
    ['AWS::ApiGateway::Stage', Object.keys(STAGE_KEPT_ON_REMOVAL)],
    ['AWS::ApiGateway::Authorizer', Object.keys(AUTHORIZER_KEPT_ON_REMOVAL)],
    ['AWS::Pipes::Pipe', PIPE_KEPT_ON_REMOVAL],
    ['AWS::DLM::LifecyclePolicy', DLM_KEPT],
    ['AWS::DocDB::DBCluster', DOCDB_CLUSTER_KEPT_ON_REMOVAL],
    ['AWS::DocDB::DBInstance', DOCDB_INSTANCE_KEPT_ON_REMOVAL],
    ['AWS::Neptune::DBCluster', CLUSTER_KEPT_ON_REMOVAL],
    ['AWS::Neptune::DBInstance', INSTANCE_KEPT_ON_REMOVAL],
    ['AWS::ElastiCache::CacheCluster', ELASTICACHE_KEPT],
    ['AWS::RDS::DBProxy', [...DBPROXY_KEPT]],
    ['AWS::FSx::FileSystem', FSX_KEPT],
  ])('never resends what the provider keeps on a removal: %s', async (type, kept) => {
    expect(kept.length).toBeGreaterThan(0);
    expect(await resend(type, registry.getProvider(type), [...kept])).toEqual([]);
  });

  it('names every keep list a provider declares in the case above', () => {
    const root = 'src/provisioning/providers';
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts')
    );
    const lists = files.flatMap((file) =>
      [
        ...readFileSync(join(root, file), 'utf8').matchAll(
          /^(?:export )?const (\w*(?:KEPT|KEEPS)_\w*ON_(?:REMOVAL|OMISSION)\w*)\b/gm
        ),
      ].map((match) => match[1]!)
    );
    expect(lists.filter((name) => !name.endsWith('_NOTE')).sort()).toEqual([
      'AUTHORIZER_KEPT_ON_REMOVAL',
      'CFN_KEEPS_ON_REMOVAL',
      'CFN_KEEPS_ON_REMOVAL',
      'CFN_KEEPS_ON_REMOVAL_FOR_SHAPE',
      'CFN_KEEPS_TOP_LEVEL_ON_REMOVAL',
      'CLUSTER_KEPT_ON_REMOVAL',
      'DOCDB_CLUSTER_KEPT_ON_REMOVAL',
      'DOCDB_INSTANCE_KEPT_ON_REMOVAL',
      'INSTANCE_KEPT_ON_REMOVAL',
      'KEPT_ON_REMOVAL',
      'KEPT_ON_REMOVAL',
      // Members of blocks, not top-level properties.
      'KEPT_ON_REMOVAL_MEMBERS',
      'PIPE_KEPT_ON_REMOVAL',
      'SERVICE_KEPT_ON_REMOVAL',
      'STAGE_KEPT_ON_REMOVAL',
      // What the API keeps when a call omits it; a template's removal resets most of them.
      'USER_POOL_KEPT_ON_OMISSION',
    ]);
  });

  it('leaves out a create-only property even if the ledger says it resets', async () => {
    const type = 'AWS::Logs::LogGroup';
    const row = CC_TOP_LEVEL_REMOVALS.get(type)!['RetentionInDays']!;
    const get = vi
      .spyOn(CC_TOP_LEVEL_REMOVALS, 'get')
      .mockReturnValue({ LogGroupName: row, RetentionInDays: row });
    try {
      expect(
        await resend(type, registry.getProvider(type), ['LogGroupName', 'RetentionInDays'])
      ).toEqual(['RetentionInDays']);
    } finally {
      get.mockRestore();
    }
  });

  it.each([
    ['a retry count nobody measured', 'AWS::Lambda::EventInvokeConfig', 'MaximumRetryAttempts'],
    ['a stream retention AWS keeps', 'AWS::Kinesis::Stream', 'RetentionPeriodHours'],
    ['a versioned bucket, which cannot go back', 'AWS::S3::Bucket', 'VersioningConfiguration'],
    ['an account-wide setting', 'AWS::LakeFormation::DataLakeSettings', 'Admins'],
    ['a permissions boundary', 'AWS::IAM::Role', 'PermissionsBoundary'],
    ['a block with create-only members', 'AWS::FSx::FileSystem', 'LustreConfiguration'],
    ['a create-only property', 'AWS::Logs::LogGroup', 'LogGroupName'],
    ['a grant list', 'AWS::IAM::Role', 'ManagedPolicyArns'],
    ['a list standalone rules write', 'AWS::EC2::SecurityGroup', 'SecurityGroupIngress'],
    ['a capacity autoscaling moves', 'AWS::DynamoDB::Table', 'ProvisionedThroughput'],
    ['a tag list', 'AWS::Logs::LogGroup', 'Tags'],
  ])('still refuses %s: %s %s', async (_what, type, key) => {
    expect(await resend(type, registry.getProvider(type), [key])).toEqual([]);
  });

  describe('the record decides too', () => {
    const TYPE = 'AWS::Logs::LogGroup';
    const KEY = 'RetentionInDays';
    const provider = registry.getProvider(TYPE);
    const note = (more: Partial<ResourceState>, provisionedBy = 'sdk') => {
      const { record, outcome } = caseOf(TYPE, [KEY], more);
      return noteResentRemovals(record, outcome, { provider, provisionedBy }).then((keys) => {
        expect(resentRemovalsOf(outcome)).toEqual(keys);
        return keys;
      });
    };

    it('resends it on the SDK route', async () => {
      expect(await note({})).toEqual([KEY]);
    });

    it.each([
      ['a Cloud Control record', { provisionedBy: 'cc-api', ccRemovalShownKeys: [KEY] }, 'cc-api'],
      ['an SDK record now routed to Cloud Control', {}, 'cc-api'],
      ['a key the template still declares', { properties: { [KEY]: 7 } }, 'sdk'],
      ['a key the deploy did not remove', { sdkRemovalShownKeys: [] }, 'sdk'],
      ['a key whose baseline holds a mask', { observedMaskedLeaves: [[KEY]] }, 'sdk'],
      ['a record without a baseline', { observedProperties: undefined }, 'sdk'],
    ] as const)('leaves out %s', async (_what, more, route) => {
      expect(await note(more as unknown as Partial<ResourceState>, route)).toEqual([]);
    });

    it('leaves out a key the provider declares it does not reset', async () => {
      const { record, outcome } = caseOf(TYPE, [KEY]);
      const declares = { removalHandledInUpdate: new Map([[TYPE, new Set<string>()]]) };
      expect(
        await noteResentRemovals(record, outcome, {
          provider: declares as unknown as ResourceProvider,
          provisionedBy: 'sdk',
        })
      ).toEqual([]);
    });
  });
});

describe('the re-read after a resent removal, when comparing with the sent value throws', () => {
  const verify = async (
    changes: string[],
    withheld?: Array<{ path: string; reason: string }>
  ): Promise<{ lines: string[]; result: Awaited<ReturnType<typeof verifyRevertedStack>> }> => {
    const lines: string[] = [];
    const push = (m: string): number => lines.push(m);
    const logger = { getLevel: () => 'info', setLevel: () => undefined, warn: push, error: push };
    const outcome = {
      kind: 'drifted',
      logicalId: 'L',
      resourceType: 'AWS::Logs::LogGroup',
      changes: changes.map((path) => ({ path, stateValue: 1, awsValue: 2 })),
      awsProperties: {},
    };
    const result = await verifyRevertedStack(
      'S',
      'us-east-1',
      [
        {
          stackName: 'S',
          region: 'us-east-1',
          logicalId: 'L',
          resourceType: 'AWS::Logs::LogGroup',
          paths: ['RetentionInDays', 'KmsKeyId', 'LogGroupClass'],
          resentRemovals: ['RetentionInDays'],
          ...(withheld && { withheld }),
          differsFromSent: () => {
            throw new Error('secret-ish');
          },
        },
      ],
      async () => ({ outcomes: [outcome] }) as unknown as StackDriftReport,
      logger as unknown as ConsoleLogger,
      []
    );
    return { lines, result };
  };

  it('names the other keys that still differ as not verified', async () => {
    const { lines, result } = await verify(['RetentionInDays', 'KmsKeyId']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('could not verify the revert of KmsKeyId:');
    expect(lines[1]).toContain('RetentionInDays');
    expect(lines.join()).not.toContain('secret-ish');
    expect(result).toMatchObject({ removalLeft: 1, notApplied: 0, unverified: 0 });
  });

  it('says nothing more when only the removed key differs', async () => {
    const { lines, result } = await verify(['RetentionInDays']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('RetentionInDays');
    expect(result).toMatchObject({ removalLeft: 1 });
  });

  it('leaves a withheld key to its own reason', async () => {
    const { lines } = await verify(
      ['RetentionInDays', 'KmsKeyId'],
      [{ path: 'KmsKeyId', reason: 'withheld-reason' }]
    );
    expect(lines.join()).toContain('withheld-reason');
    expect(lines.join()).not.toContain('could not verify');
  });

  it('reports the whole resource as not verified when the removed key settled', async () => {
    const { lines, result } = await verify(['KmsKeyId']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('could not verify it');
    expect(result).toMatchObject({ unverified: 1 });
  });
});
