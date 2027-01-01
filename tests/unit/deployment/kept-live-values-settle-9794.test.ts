/**
 * go-to-k/cdkd#9794: a member the template dropped and the provider keeps at the live value
 * settles, for every provider path whose kept member sits in a list entry (elsewhere a comparison
 * against the template ignores a member it does not declare). Through the deploy's real drain with
 * the real providers. A value AWS did not apply beside the kept one is still named unsettled.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import {
  KEPT_LIST_ENTRIES,
  KEPT_LIST_MEMBERS,
  KEPT_ON_EMPTY,
  keptFields,
} from '../../../src/provisioning/kept-list-members.js';
import { NESTED_UNSET_REVERT_VERDICTS } from '../../../src/provisioning/nested-unset-revert-verdicts.js';
import {
  unsettledAfterUpdate,
  unsettledAfterUpdateWithItems,
} from '../../../src/deployment/unsettled-convergence.js';
import { failedPositions, type FailedPosition, type KeptMember } from '../../../src/deployment/kept-members.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Bag = Record<string, unknown>;
const { realAws } = loadProviderRegistries();

async function drain(type: string, before: Bag, held: Bag, after: Bag, read: Bag, kept?: readonly KeptMember[], failed?: readonly FailedPosition[]) {
  const warns: string[] = [];
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: (m: string) => void warns.push(m) },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: realAws,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = { physicalId: 'p-1', resourceType: type, provisionedBy: 'sdk' as const, attributes: {}, dependencies: [] };
  const next: Record<string, ResourceState> = { R: { ...base, properties: after } };
  capture.kickOffObservedCapture(
    { readCurrentState: async () => structuredClone(read) } as never,
    'R', 'p-1', type, after, { afterOwnWrite: true }, undefined, undefined,
    { sent: [], inPlace: true, ...(kept && { keptMembers: kept }), failed }
  );
  await capture.drainObservedCaptures(next, { R: { ...base, properties: before, observedProperties: held } });
  return { record: next['R']!, warns };
}

/** The settle check after a re-send of a key an earlier deploy left unsettled. */
async function resend(type: string, desired: Bag, read: Bag, kept?: readonly KeptMember[]) {
  const real = realAws.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider;
  const provider = new Proxy(real, {
    get: (target, name) =>
      name === 'readCurrentState'
        ? async () => structuredClone(read)
        : ['readUnsettled', 'unsettledInTransition'].includes(String(name))
          ? undefined
          : (Reflect.get(target, name, target) as unknown),
  });
  return unsettledAfterUpdate({
    provider,
    logicalId: 'R',
    physicalId: 'p-1',
    resourceType: type,
    recordedProperties: desired,
    names: new Set(Object.keys(desired)),
    desired,
    keptMembers: kept,
  });
}

interface Row {
  name: string;
  type: string;
  /** The property holding the list, around one entry. */
  around: (entry: Bag) => Bag;
  entry: Bag;
  kept: Bag;
  /** A declared member of the entry, changed by the same update. */
  change: Bag;
  /** Whether the read shows the member and the comparison counts it. */
  reported: boolean;
}

const ROWS: Row[] = [
  {
    name: 'ASG lifecycle hook',
    type: 'AWS::AutoScaling::AutoScalingGroup',
    around: (entry) => ({ LifecycleHookSpecificationList: [entry] }),
    entry: { LifecycleHookName: 'h', LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING', DefaultResult: 'CONTINUE' },
    kept: { HeartbeatTimeout: 60, NotificationMetadata: 'm' },
    change: { DefaultResult: 'ABANDON' },
    reported: true,
  },
  {
    name: 'RDS additional volume',
    type: 'AWS::RDS::DBInstance',
    around: (entry) => ({ AdditionalStorageVolumes: [entry] }),
    entry: { VolumeName: 'rdsdbdata2', StorageType: 'gp3', AllocatedStorage: '200' },
    kept: { MaxAllocatedStorage: 1000, Iops: 13000 },
    change: { AllocatedStorage: '300' },
    reported: false,
  },
  {
    name: 'DB proxy auth description',
    type: 'AWS::RDS::DBProxy',
    around: (entry) => ({ Auth: [entry] }),
    entry: { AuthScheme: 'SECRETS', SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s', IAMAuth: 'DISABLED' },
    kept: { Description: 'd' },
    change: { IAMAuth: 'REQUIRED' },
    reported: true,
  },
  {
    name: 'Fraud Detector variable',
    type: 'AWS::FraudDetector::Detector',
    around: (entry) => ({ EventType: { Name: 'e', Inline: true, EventVariables: [entry] } }),
    entry: { Name: 'v', Inline: true, DataType: 'STRING', DataSource: 'EVENT', DefaultValue: 'x' },
    kept: { Description: 'd', VariableType: 'FREE_FORM_TEXT' },
    change: { DefaultValue: 'y' },
    reported: true,
  },
];

it('S3 settles the reset from NONE to SSE-C while still checking the declared algorithm', async () => {
  const type = 'AWS::S3::Bucket';
  const encryption = (algorithm: string, blocked?: string) => ({
    BucketEncryption: {
      ServerSideEncryptionConfiguration: [{
        ServerSideEncryptionByDefault: { SSEAlgorithm: algorithm },
        BucketKeyEnabled: true,
        ...(blocked && { BlockedEncryptionTypes: { EncryptionType: [blocked] } }),
      }],
    },
  });
  const before = encryption('AES256', 'NONE');
  const desired = encryption('AES256');
  const read = encryption('AES256', 'SSE-C');
  const { record, warns } = await drain(type, before, before, desired, read);
  expect(record.unsettledProperties).toBeUndefined();
  expect(record.sentUnshownKeys).toBeUndefined();
  expect(record.observedProperties).toEqual(read);
  expect(warns).toEqual([]);
  expect(await resend(type, desired, read)).toEqual([]);
  const changed = await drain(type, read, read, encryption('aws:kms'), read);
  expect(changed.record.unsettledProperties).toEqual(['BucketEncryption']);
});

describe('a member kept on purpose settles', () => {
  for (const row of ROWS) {
    const v1 = row.around({ ...row.entry, ...row.kept });
    const v2 = row.around(row.entry);
    const changed = row.around({ ...row.entry, ...row.change });
    const [key] = Object.keys(v1);

    it(`${row.name}: the kept member alone was dropped`, async () => {
      const { record, warns } = await drain(row.type, v1, v1, v2, v1, keptFields(row.type, v2).keptMembers);
      expect(record.unsettledProperties).toBeUndefined();
      expect(record.sentUnshownKeys).toBeUndefined();
      expect(warns).toEqual([]);
      expect(record.observedProperties).toEqual(v1);
    });

    // An instance's volumes are judged by its own wait for the change, never by the drain.
    it.skipIf(row.type === 'AWS::RDS::DBInstance')(`${row.name}: a declared member AWS did not apply is still named`, async () => {
      const { record } = await drain(row.type, v1, v1, changed, v1, keptFields(row.type, changed).keptMembers);
      expect(record.unsettledProperties).toEqual([key]);
    });

    it(`${row.name}: ${row.reported ? 'needs the report' : 'needs no report, as its read or comparison leaves the member out'}`, async () => {
      const { record } = await drain(row.type, v1, v1, v2, v1);
      expect(record.unsettledProperties).toEqual(row.reported ? [key] : undefined);
      expect(await resend(row.type, v2, v1)).toEqual(row.reported ? [key] : []);
      expect(KEPT_LIST_MEMBERS.has(row.type)).toBe(row.reported);
    });

    it(`${row.name}: a re-send of a key an older cdkd left unsettled settles it`, async () => {
      expect(await resend(row.type, v2, v1, keptFields(row.type, v2).keptMembers)).toEqual([]);
    });
  }
});

/**
 * Rows of the measured revert ledger that say AWS keeps an omitted member of a list entry: each is
 * reported by its provider, or here with what settles it.
 */
const SETTLES_WITHOUT: Record<string, string> = {
  'AWS::DynamoDB::GlobalTable Replicas.[Region].ResourcePolicy': 'a template removal deletes it',
  'AWS::DynamoDB::GlobalTable Replicas.[Region].ReplicaStreamSpecification':
    'a template removal deletes it',
  'AWS::DynamoDB::GlobalTable Replicas.[Region].KinesisStreamSpecification.ApproximateCreationDateTimePrecision':
    'a template removal sends the default',
  'AWS::RDS::DBInstance AdditionalStorageVolumes.[VolumeName].MaxAllocatedStorage':
    'the comparison takes only the declared members of a volume',
};

it('every measured keep in a list entry is reported by its provider or settles without it', () => {
  const kept = [...NESTED_UNSET_REVERT_VERDICTS.sdk].flatMap(([type, rows]) =>
    Object.entries(rows).flatMap(([path, row]) =>
      /\.\[/.test(path) && /kept/.test(row.evidence) ? [{ type, path }] : []
    )
  );
  expect(kept.length).toBeGreaterThanOrEqual(8);
  const missing = kept.filter(({ type, path }) => {
    const row = KEPT_LIST_MEMBERS.get(type);
    const [list, member] = path.split(/\.\[\w*\]\./);
    const isReported = row?.includes(`${list}[].${member}`) === true;
    return !isReported && SETTLES_WITHOUT[`${type} ${path}`] === undefined;
  });
  expect(missing).toEqual([]);
});

describe('an entry the provider never removes, and a list whose [] it ignores', () => {
  const E = (Key: string, Value: string): Bag => ({ Key, Value });
  const shapes = [
    ...[...KEPT_LIST_ENTRIES].map(([type, key]) => ({
      type,
      key,
      v1: [E('a.b', '1'), E('c.d', '2')],
      v2: [E('c.d', '2')],
      changed: [E('c.d', '3')],
      read: [E('a.b', '1'), E('aws.own', 'x'), E('c.d', '2')],
    })),
    ...[...KEPT_ON_EMPTY].flatMap(([type, keys]) => keys.map((key) => {
      const held = key === 'ClusterSettings' ? [{ Name: 'containerInsights', Value: 'enabled' }] : ['sg-1'];
      return { type, key, v1: held, v2: [], changed: undefined, read: held };
    })),
  ];

  it.each(shapes)('$type $key settles, and only with the report', async (shape) => {
    const { type, key } = shape;
    const [v1, v2, read] = [{ [key]: shape.v1 }, { [key]: shape.v2 }, { [key]: shape.read }];
    const kept = keptFields(type, v2).keptMembers;
    const { record } = await drain(type, v1, read, v2, read, kept);
    expect(record.unsettledProperties).toBeUndefined();
    expect(record.sentUnshownKeys).toBeUndefined();
    expect(await resend(type, v2, read, kept)).toEqual([]);
    expect(await resend(type, v2, read)).toEqual([key]);
  });

  it.each(shapes.filter((shape) => shape.changed))(
    '$type $key: a changed entry AWS did not apply is still named',
    async ({ type, key, v1, changed, read }) => {
      const next = { [key]: changed };
      const kept = keptFields(type, next).keptMembers;
      const shown = { [key]: read };
      const { record } = await drain(type, { [key]: v1 }, shown, next, shown, kept);
      expect(record.unsettledProperties).toEqual([key]);
      expect(await resend(type, next, shown, kept)).toEqual([key]);
    }
  );

  it('a list that is not empty is compared as the template has it', () => {
    for (const [type, keys] of KEPT_ON_EMPTY) {
      for (const key of keys) expect(keptFields(type, { [key]: ['sg-2'] })).toEqual({});
    }
  });

  it('a [] that came from an AWS read is not one the template left empty', () => {
    for (const [type, keys] of KEPT_ON_EMPTY) {
      for (const key of keys) {
        expect(keptFields(type, { [key]: [] }, true)).toEqual({});
        expect(keptFields(type, { [key]: [] }, false)).toEqual({ keptMembers: [{ path: [key] }] });
      }
    }
  });
});

it('the update of every type in the tables returns the report', () => {
  const files: Record<string, string> = {
    'AWS::AutoScaling::AutoScalingGroup': 'asg/update',
    'AWS::DocDB::DBCluster': 'docdb/cluster-update',
    'AWS::ECS::Cluster': 'ecs/cluster-task-definition',
    'AWS::ElastiCache::CacheCluster': 'elasticache/cache-cluster-update',
    'AWS::ElasticLoadBalancingV2::Listener': 'elbv2/listener',
    'AWS::ElasticLoadBalancingV2::LoadBalancer': 'elbv2/load-balancer-update',
    'AWS::ElasticLoadBalancingV2::TargetGroup': 'elbv2/target-group',
    'AWS::FraudDetector::Detector': 'frauddetector-detector-provider',
    'AWS::Neptune::DBCluster': 'neptune/cluster-update',
    'AWS::RDS::DBCluster': 'rds/cluster-update',
    'AWS::RDS::DBInstance': 'rds/instance-update',
    'AWS::RDS::DBProxy': 'rds-dbproxy/update',
    'AWS::Route53::HostedZone': 'route53/hosted-zone',
  };
  const tables = [KEPT_LIST_MEMBERS, KEPT_LIST_ENTRIES, KEPT_ON_EMPTY];
  const types = new Set(tables.flatMap((table) => [...table.keys()]));
  expect(Object.keys(files).sort()).toEqual([...types].sort());
  for (const [type, file] of Object.entries(files)) {
    const source = readFileSync(`src/provisioning/providers/${file}.ts`, 'utf8');
    const guard = KEPT_ON_EMPTY.has(type) ? /keptFields\(resourceType, properties, \S*[rR]eadback\)/g : /keptFields\(resourceType, properties/g;
    expect(source.match(guard), file).toHaveLength(1);
  }
});

describe('a value only a failed update put there is not kept', () => {
  const E = (Key: string, Value: string): Bag => ({ Key, Value });
  const LB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
  const cases = [
    {
      name: 'security groups under []',
      type: 'AWS::DocDB::DBCluster',
      key: 'VpcSecurityGroupIds',
      desired: [],
      base: ['sg-default'],
      failed: ['sg-open'],
    },
    {
      name: 'an attribute the template does not list',
      type: LB,
      key: 'LoadBalancerAttributes',
      desired: [E('c.d', '2')],
      base: [E('c.d', '2'), E('a.b', '1')],
      failed: [E('c.d', '2'), E('a.b', '9')],
    },
    {
      name: 'a list member the template does not declare',
      type: 'AWS::RDS::DBProxy',
      key: 'Auth',
      desired: [{ SecretArn: 's' }],
      base: [{ SecretArn: 's' }],
      failed: [{ SecretArn: 's', Description: 'd' }],
    },
  ];

  /** One settle check: what is named unsettled, what the record remembers, what the drain gets. */
  function check(c: Omit<(typeof cases)[number], 'name'>, live: unknown, over: Bag = {}) {
    const desired = { [c.key]: c.desired };
    const real = realAws.getProviderFor({ resourceType: c.type, provisionedBy: 'sdk' }).provider;
    const provider = new Proxy(real, {
      get: (target, name) =>
        name === 'readCurrentState'
          ? async () => structuredClone({ [c.key]: live })
          : ['readUnsettled', 'unsettledInTransition'].includes(String(name))
            ? undefined
            : (Reflect.get(target, name, target) as unknown),
    });
    return unsettledAfterUpdateWithItems({
      provider,
      logicalId: 'R',
      physicalId: 'p-1',
      resourceType: c.type,
      recordedProperties: desired,
      names: new Set([c.key]),
      desired,
      keptMembers: keptFields(c.type, desired).keptMembers,
      restoredObserved: { [c.key]: c.base },
      ...over,
    });
  }

  it.each(cases)('$name: stays unsettled now and on the next deploy, until AWS shows the template', async (c) => {
    const sent = [{ [c.key]: c.failed }];
    const first = await check(c, c.failed, { sent });
    expect(first.kept).toEqual([c.key]);
    expect([...first.heldItems.get(`${c.key}.dropped`)!]).toContain('/-');
    // The journal of the failed update is gone by then.
    const again = await check(c, c.failed, { attemptedItems: first.heldItems });
    expect(again.kept).toEqual([c.key]);
    expect([...again.heldItems.get(`${c.key}.dropped`)!]).toContain('/-');
    expect((await check(c, c.desired, { attemptedItems: first.heldItems })).kept).toEqual([]);
    expect((await check(c, c.base, { sent })).kept).toEqual([]);
    expect((await check(c, c.desired, { sent })).kept).toEqual([]);
    // A rollback names it as the forward side.
    expect((await check(c, c.failed, { forwardProperties: sent[0] })).kept).toEqual([c.key]);
  });

  it('one the update sent again from the live read is not kept either', async () => {
    const origins = (OriginSSLProtocols?: string[]) => ({
      Enabled: false,
      Origins: [
        {
          Id: 'o',
          DomainName: 'e.com',
          CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...(OriginSSLProtocols && { OriginSSLProtocols }) },
        },
      ],
    });
    const failed = origins(['TLSv1.1', 'TLSv1.2']);
    const c = {
      type: 'AWS::CloudFront::Distribution',
      key: 'DistributionConfig',
      desired: origins(),
      base: origins(['TLSv1.2']),
      failed,
    } as never;
    const path = ['DistributionConfig', 'Origins', 0, 'CustomOriginConfig', 'OriginSSLProtocols'];
    const report = (value: string[]) => ({ keptMembers: [{ path, value }] });
    const sent = [{ DistributionConfig: failed }];
    const first = await check(c, failed, { sent, ...report(['TLSv1.1', 'TLSv1.2']) });
    expect(first.kept).toEqual(['DistributionConfig']);
    const again = { attemptedItems: first.heldItems, ...report(['TLSv1.1', 'TLSv1.2']) };
    expect((await check(c, failed, again)).kept).toEqual(['DistributionConfig']);
    expect((await check(c, origins(['TLSv1.2']), { sent, ...report(['TLSv1.2']) })).kept).toEqual([]);
    expect((await check(c, failed, report(['TLSv1.1', 'TLSv1.2']))).kept).toEqual([]);
  });

  it('an AWS default a failed update spelled out settles, as the comparison takes it for unset', async () => {
    const hook = { LifecycleHookName: 'h', LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING' };
    const failed = [{ ...hook, DefaultResult: 'ABANDON', HeartbeatTimeout: 3600 }];
    const key = 'LifecycleHookSpecificationList';
    const c = { type: 'AWS::AutoScaling::AutoScalingGroup', key, desired: [hook], base: [], failed } as never;
    expect((await check(c, failed, { sent: [{ [key]: failed }] })).kept).toEqual([]);
  });

  it.each(cases)('$name: a value no failed update sent is kept as it is', async (c) => {
    expect((await check(c, c.failed)).kept).toEqual([]);
    expect((await check(c, c.failed, { sent: [{ [c.key]: c.base }] })).kept).toEqual([]);
  });
});

describe('a value declared after AWS kept another one', () => {
  const origin = (tls?: string[]): Bag => ({
    DistributionConfig: {
      Enabled: false,
      Origins: [{ Id: 'o', DomainName: 'e.com', CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...(tls && { OriginSSLProtocols: tls }) } }],
    },
  });
  const cases: [string, Bag, Bag, Bag][] = [
    ['AWS::ElastiCache::CacheCluster', { VpcSecurityGroupIds: ['sg-A'] }, { VpcSecurityGroupIds: [] }, { VpcSecurityGroupIds: ['sg-B'] }],
    ['AWS::CloudFront::Distribution', origin(['TLSv1.1', 'TLSv1.2']), origin(), origin(['TLSv1.2'])],
  ];

  it.each(cases)('%s: is unsettled while AWS still shows the kept one', async (type, live, before, after) => {
    const { record } = await drain(type, before, live, after, live);
    expect(record.unsettledProperties).toEqual(Object.keys(live));
  });
});

it('a rollback that sent the saved list, reported as nothing kept, is remembered while AWS shows the failed one', async () => {
  const settings = (Value: string): Bag[] => [{ Name: 'containerInsights', Value }];
  const type = 'AWS::ECS::Cluster';
  const desired = { ClusterSettings: [] };
  const check = (live: Bag[], over: Bag) => {
    const real = realAws.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider;
    const provider = new Proxy(real, {
      get: (target, name) =>
        name === 'readCurrentState'
          ? async () => ({ ClusterSettings: live })
          : ['readUnsettled', 'unsettledInTransition'].includes(String(name))
            ? undefined
            : (Reflect.get(target, name, target) as unknown),
    });
    return unsettledAfterUpdateWithItems({
      provider,
      logicalId: 'R',
      physicalId: 'p-1',
      resourceType: type,
      recordedProperties: desired,
      names: new Set(['ClusterSettings']),
      desired,
      restoredObserved: { ClusterSettings: settings('disabled') },
      ...over,
    });
  };
  const forwardProperties = { ClusterSettings: settings('enabled') };
  const rollback = await check(settings('enabled'), { forwardProperties });
  expect(rollback.kept).toEqual(['ClusterSettings']);
  // The next deploy sends nothing, and reports the list as kept.
  const keptMembers = keptFields(type, desired).keptMembers;
  const next = { keptMembers, attemptedItems: rollback.heldItems };
  expect((await check(settings('enabled'), next)).kept).toEqual(['ClusterSettings']);
  expect((await check([], next)).kept).toEqual([]);
  expect((await check(settings('disabled'), { forwardProperties })).kept).toEqual([]);
});

it('the final save marks a failed value, also beside a mask, but not on an entry it cannot match', async () => {
  const type = 'AWS::RDS::DBProxy';
  const failed = [{ path: ['Auth', 0, 'Description'], value: undefined, ifShown: true as const }];
  const auth = (SecretArn: string, more: Bag = {}): Bag => ({ Auth: [{ SecretArn, ...more }] });
  const read = auth('s', { Description: 'd' });
  const save = (own: Bag) => drain(type, own, auth('s'), own, read, undefined, failed);
  expect((await save(auth('s'))).record.unsettledProperties).toEqual(['Auth']);
  for (const arn of ['{{resolve:ssm:/p}}', '{{resolve:secretsmanager:n:SecretString:k}}', '***', 'arn:***:x']) {
    expect((await save(auth(arn))).record.unsettledProperties, arn).toBeUndefined();
  }
  const attributes = (stickiness: string, bucket: string): Bag => ({
    TargetGroupAttributes: [
      { Key: 'bucket', Value: bucket },
      { Key: 'stickiness.enabled', Value: stickiness },
    ],
  });
  const template = { TargetGroupAttributes: [{ Key: 'bucket', Value: '***' }] };
  const before = attributes('false', '***');
  const position = {
    path: ['TargetGroupAttributes'],
    value: before['TargetGroupAttributes'],
    entries: true as const,
    ifShown: true as const,
  };
  const shown = async (stickiness: string) => {
    const read = attributes(stickiness, 'b');
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    return (await drain(type, template, before, template, read, undefined, [position])).record;
  };
  expect((await shown('true')).unsettledItems).toEqual({ 'TargetGroupAttributes.dropped': ['/-'] });
  expect((await shown('false')).unsettledProperties).toBeUndefined();
});

it('an entry the failed update did not send takes no evidence from one the template matches', () => {
  const position = { path: ['Auth', 0, 'Description'] };
  const find = (Auth: Bag[]) =>
    failedPositions([position], {
      desired: { Auth: [{ SecretArn: 'a' }, { SecretArn: 'b', Description: 'x' }] },
      baseline: undefined,
      failed: [{ Auth }],
      known: () => false,
    });
  expect(find([{ SecretArn: 'b', Description: 'x' }])).toEqual([]);
  expect(find([{ SecretArn: 'other', Description: 'x' }])).toHaveLength(1);
});

describe('a failed update written in another way than the template (go-to-k/cdkd#9794)', () => {
  const position = { path: ['Config', 'Origins', 0, 'Custom', 'SSLProtocols'] };
  const origin = (Custom: Bag) => ({ Id: 'o', Custom });
  const find = (Origins: unknown) =>
    failedPositions([position], {
      desired: { Config: { Origins: [origin({ Port: 1 })] } },
      baseline: { Config: { Origins: [origin({ Port: 1 })] } },
      failed: [{ Config: { Origins } }],
      known: () => false,
    });

  it.each([
    ['the template\'s form', [origin({ SSLProtocols: ['v1'] })]],
    ['a list with its quantity', { Quantity: 1, Items: [origin({ SSLProtocols: ['v1'] })] }],
    ['a key in another case', [origin({ SslProtocols: { Quantity: 1, Items: ['v1'] } })]],
    ['a parent key in another case', [{ Id: 'o', custom: { SSLProtocols: ['v1'] } }]],
    ['a reference for the list', '{{resolve:ssm:/origins}}'],
  ])('%s is evidence', (_form, origins) => {
    expect(find(origins)).toHaveLength(1);
  });

  it('a plain list where the template has one with its quantity is evidence too', () => {
    const wrapped = { Config: { Origins: { Quantity: 1, Items: [origin({ Port: 1 })] } } };
    const found = failedPositions([{ path: ['Config', 'Origins', 'Items', 0, 'Custom', 'SSLProtocols'] }], {
      desired: wrapped,
      baseline: wrapped,
      failed: [{ Config: { Origins: [origin({ SSLProtocols: ['v1'] })] } }],
      known: () => false,
    });
    expect(found).toHaveLength(1);
  });

  it.each([
    ['without the member', [origin({ Port: 2 })]],
    ['without the list', undefined],
  ])('one %s is none', (_form, origins) => {
    expect(find(origins)).toEqual([]);
  });
});
