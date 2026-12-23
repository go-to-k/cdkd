/**
 * go-to-k/cdkd#8445: the settle proof after a successful update
 * (`unsettledAfterUpdate`) compares what the update SENT with what AWS holds.
 * A provider's `canonicalizeDesiredProperties` is the fold onto what the wire
 * sends, in the read's spelling (an S3 lifecycle rule's `false`
 * `ExpiredObjectDeleteMarker` is not sent; a Kinesis `ALL` metric is sent
 * expanded), so the proof applies it to the sent side: a declared value the
 * writer folds is settled once AWS holds the folded value, and a value AWS
 * does not hold stays unsettled.
 *
 * Generated over every registered SDK type whose provider has the fold: each
 * needs an entry in {@link SAMPLES}, so a new fold cannot land untested here.
 */
import { describe, it, expect } from 'vite-plus/test';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

setAwsClients(new AwsClients({ region: 'us-east-1' }));
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

type Bag = Record<string, unknown>;

const lifecycle = (...rules: Bag[]): Bag => ({ LifecycleConfiguration: { Rules: rules } });

/**
 * Per type, bags whose fold changes a declared top-level value. An empty list
 * states the provider's fold changes nothing declared for that type.
 */
const SAMPLES: Readonly<Record<string, readonly Bag[]>> = {
  'AWS::S3::Bucket': [
    // The issue: a `false` marker the writer omits.
    lifecycle({ Id: 'r', Status: 'Enabled', ExpiredObjectDeleteMarker: false, ExpirationInDays: 30 }),
    lifecycle({
      Id: 'r',
      Status: 'Enabled',
      ExpiredObjectDeleteMarker: false,
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
    }),
    // Defaulted-but-sent `Status` and `Filter`, and the tolerated spellings.
    lifecycle({ Id: 'r', ExpirationInDays: 30 }),
    lifecycle({ Id: 'r', Status: 'Enabled', Transitions: [{ Days: 30, StorageClass: 'GLACIER' }] }),
    lifecycle({
      Id: 'r',
      Status: 'Enabled',
      Transition: { TransitionInDays: 30, StorageClass: 'GLACIER' },
    }),
    lifecycle({ Id: 'r', Status: 'Enabled', NoncurrentVersionExpirationInDays: 7 }),
    lifecycle({ Id: 'r', Status: 'Enabled', Expiration: { Days: 30 } }),
  ],
  'AWS::Kinesis::Stream': [{ DesiredShardLevelMetrics: ['ALL'] }],
  'AWS::Cognito::UserPool': [{ MfaConfiguration: '', WebAuthnRelyingPartyID: 'auth.example.com' }],
  'AWS::EC2::Subnet': [{ VpcId: 'vpc-1', EnableDns64: 'true', Ipv4NetmaskLength: '28' }],
  'AWS::EC2::VPC': [{ Ipv4NetmaskLength: '28' }],
  'AWS::EC2::SecurityGroupIngress': [
    { GroupId: 'sg-1', IpProtocol: 6, FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
  ],
  'AWS::EC2::SecurityGroup': [
    {
      GroupDescription: 'd',
      SecurityGroupIngress: [{ IpProtocol: 6, FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' }],
    },
  ],
  'AWS::EC2::Route': [
    {
      RouteTableId: 'rtb-1',
      DestinationCidrBlock: '0.0.0.0/0',
      DestinationIpv6CidrBlock: '::/0',
      GatewayId: 'igw-1',
    },
  ],
  // An empty name counts as none, so it is not sent as declared (go-to-k/cdkd#9017).
  'AWS::Glue::Connection': [{ ConnectionInput: { Name: '', ConnectionType: 'NETWORK' } }],
  'AWS::Glue::Database': [{ DatabaseInput: { Name: '', Description: 'd' } }],
  'AWS::Glue::Table': [{ DatabaseName: 'db', TableInput: { Name: '', Description: 'd' } }],
  // Adds an undeclared `StreamSpecification` only: no declared value changes.
  'AWS::DynamoDB::GlobalTable': [],
  // The EC2 provider's other types: its fold returns them unchanged.
  'AWS::EC2::InternetGateway': [],
  'AWS::EC2::EIP': [],
  'AWS::EC2::VPCGatewayAttachment': [],
  'AWS::EC2::NatGateway': [],
  'AWS::EC2::RouteTable': [],
  'AWS::EC2::SubnetRouteTableAssociation': [],
  'AWS::EC2::Instance': [],
  'AWS::EC2::NetworkAcl': [],
  'AWS::EC2::NetworkAclEntry': [],
  'AWS::EC2::SubnetNetworkAclAssociation': [],
};

const FOLDING_TYPES = registry
  .getRegisteredTypes()
  .filter((type) => typeof registry.getProvider(type).canonicalizeDesiredProperties === 'function')
  .sort();

/** The registered provider, its read answering `live` and nothing in transition. */
function reading(type: string, live: Bag, verdict = true): ResourceProvider {
  return Object.assign(Object.create(registry.getProvider(type)) as ResourceProvider, {
    readUnsettled: undefined,
    unsettledInTransition: undefined,
    readCurrentState: async () => live,
    // Withdrawn, the shared sent fold alone decides (S3 lifecycle included).
    ...(verdict ? {} : { unsettledValueSettled: undefined }),
  });
}

function proof(
  type: string,
  desired: Bag,
  live: Bag,
  names: Iterable<string>,
  verdict = true
): Promise<string[]> {
  return unsettledAfterUpdate({
    provider: reading(type, live, verdict),
    logicalId: 'R',
    physicalId: 'phys-1',
    resourceType: type,
    recordedProperties: {},
    names: new Set(names),
    desired,
  });
}

/**
 * The declared top-level names the fold changes (`names`; `dropped`, those it
 * removes: never sent), with the folded bag.
 */
function folded(type: string, bag: Bag): { names: string[]; dropped: string[]; sent: Bag } {
  const sent = registry.getProvider(type).canonicalizeDesiredProperties!(type, bag);
  const names = Object.keys(bag).filter(
    (name) => JSON.stringify(sent[name]) !== JSON.stringify(bag[name])
  );
  return { names, dropped: names.filter((name) => !Object.hasOwn(sent, name)), sent };
}

describe('settle proof over the sent-value fold (go-to-k/cdkd#8445)', () => {
  it('covers every registered type whose provider folds the desired bag', () => {
    // Floor: the six providers with the hook today (S3, GlobalTable, EC2, Cognito, Kinesis, Glue).
    expect(FOLDING_TYPES.length).toBeGreaterThanOrEqual(6);
    expect(FOLDING_TYPES).toEqual(Object.keys(SAMPLES).sort());
  });

  const cases = Object.entries(SAMPLES).flatMap(([type, bags]) =>
    bags.map((bag, index) => ({ label: `${type} #${index}`, type, bag }))
  );

  // `live` is the fold's output: each fold's contract is the read's spelling
  // (the S3 cases below, and the s3-lifecycle integ, check real read shapes).
  it.each(cases)('$label: each folded name is settled once AWS holds what was sent', async ({ type, bag }) => {
    const { names, sent } = folded(type, bag);
    // A sample that folds nothing proves nothing.
    expect(names.length).toBeGreaterThan(0);
    await expect(proof(type, bag, sent, names)).resolves.toEqual([]);
    await expect(proof(type, bag, sent, names, false)).resolves.toEqual([]);
  });

  const droppingCases = cases.filter(({ type, bag }) => folded(type, bag).dropped.length > 0);

  it.each(droppingCases)('$label: a dropped name settles only while AWS holds nothing there', async ({ type, bag }) => {
    const { dropped, sent } = folded(type, bag);
    await expect(proof(type, bag, sent, dropped)).resolves.toEqual([]);
    // The writer never sent it, so whatever AWS holds there is not the template.
    const held = { ...sent, ...Object.fromEntries(dropped.map((n) => [n, bag[n]])) };
    await expect(proof(type, bag, held, dropped)).resolves.toEqual(dropped);
  });

  it('has a sample whose fold drops a declared name', () => {
    expect(droppingCases.length).toBeGreaterThan(0);
  });

  it.each(cases)('$label: a folded name AWS does not hold stays unsettled', async ({ type, bag }) => {
    const { names, dropped, sent } = folded(type, bag);
    for (const name of names.filter((n) => !dropped.includes(n))) {
      await expect(proof(type, bag, { ...sent, [name]: 'not-what-was-sent' }, [name])).resolves.toEqual([
        name,
      ]);
    }
  });
});

describe('S3 lifecycle ExpiredObjectDeleteMarker (go-to-k/cdkd#8445)', () => {
  const S3 = 'AWS::S3::Bucket';
  const rule = (extra: Bag): Bag => ({
    Id: 'r',
    Status: 'Enabled',
    Filter: { Prefix: '' },
    AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
    ...extra,
  });
  const read = lifecycle(rule({}));

  it('a declared false marker equals its absence in the read', async () => {
    await expect(
      proof(S3, lifecycle(rule({ ExpiredObjectDeleteMarker: false })), read, ['LifecycleConfiguration'])
    ).resolves.toEqual([]);
  });

  it('a declared true marker AWS lacks stays unsettled', async () => {
    await expect(
      proof(S3, lifecycle(rule({ ExpiredObjectDeleteMarker: true })), read, ['LifecycleConfiguration'])
    ).resolves.toEqual(['LifecycleConfiguration']);
  });

  it('a declared true marker AWS holds is settled', async () => {
    await expect(
      proof(
        S3,
        lifecycle(rule({ ExpiredObjectDeleteMarker: true })),
        lifecycle(rule({ ExpiredObjectDeleteMarker: true })),
        ['LifecycleConfiguration']
      )
    ).resolves.toEqual([]);
  });

  it('a true marker beside a day count, which the writer drops with a warning, stays unsettled', async () => {
    await expect(
      proof(
        S3,
        lifecycle(rule({ ExpiredObjectDeleteMarker: true, ExpirationInDays: 30 })),
        lifecycle(rule({ ExpirationInDays: 30 })),
        ['LifecycleConfiguration']
      )
    ).resolves.toEqual(['LifecycleConfiguration']);
  });
});

describe('the sent fold fallback (go-to-k/cdkd#8445)', () => {
  const stub = (fold: (bag: Bag) => Bag): ResourceProvider =>
    ({
      canonicalizeDesiredProperties: (_type: string, bag: Bag) => fold(bag),
      readCurrentState: async () => ({ Mode: 'blank' }),
    }) as unknown as ResourceProvider;
  const run = (provider: ResourceProvider, desired: Bag) =>
    unsettledAfterUpdate({
      provider,
      logicalId: 'R',
      physicalId: 'p',
      resourceType: 'Custom::Probe',
      recordedProperties: {},
      names: new Set(['Mode']),
      desired,
    });

  it('a fold that throws compares the bags as they are', async () => {
    const boom = (): Bag => {
      throw new Error('fold failed');
    };
    await expect(run(stub(boom), { Mode: 'blank' })).resolves.toEqual([]);
    await expect(run(stub(boom), { Mode: 'ON' })).resolves.toEqual(['Mode']);
  });
});

describe('values the fold or AWS supplies (go-to-k/cdkd#8445 review)', () => {
  const S3 = 'AWS::S3::Bucket';
  const LC = ['LifecycleConfiguration'];

  it('an S3 rule declared without an Id settles against the Id S3 generated', async () => {
    const declared = lifecycle({ Status: 'Enabled', ExpirationInDays: 30, Prefix: 'logs/' });
    const read = lifecycle({ Id: 'NGQ0ZTQ0', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 });
    await expect(proof(S3, declared, read, LC)).resolves.toEqual([]);
    const other = lifecycle({ Id: 'NGQ0ZTQ0', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 60 });
    await expect(proof(S3, declared, other, LC)).resolves.toEqual(LC);
  });

  it('a quoted S3 object size settles against the number S3 reads back', async () => {
    const rule = (size: unknown): Bag => ({
      Id: 'big',
      Status: 'Enabled',
      ExpirationInDays: 30,
      Filter: { ObjectSizeGreaterThan: size },
    });
    await expect(proof(S3, lifecycle(rule('1048576')), lifecycle(rule(1048576)), LC)).resolves.toEqual([]);
    await expect(proof(S3, lifecycle(rule('1048576')), lifecycle(rule(2048)), LC)).resolves.toEqual(LC);
  });

  it('an emptied S3 notification list AWS still holds stays unsettled', async () => {
    const topic = { Topic: 'arn:aws:sns:us-east-1:000000000000:t', Event: 's3:ObjectCreated:*' };
    const names = ['NotificationConfiguration'];
    const desired = { NotificationConfiguration: { TopicConfigurations: [] } };
    await expect(
      proof(S3, desired, { NotificationConfiguration: { TopicConfigurations: [topic] } }, names)
    ).resolves.toEqual(names);
    await expect(
      proof(S3, desired, { NotificationConfiguration: { TopicConfigurations: [] } }, names)
    ).resolves.toEqual([]);
  });

  it('a notification family or EventBridge delivery the update replaced away stays unsettled', async () => {
    const queue = { Queue: 'arn:aws:sqs:us-east-1:000000000000:q', Event: 's3:ObjectCreated:*' };
    const names = ['NotificationConfiguration'];
    const off = { EventBridgeConfiguration: { EventBridgeEnabled: false } };
    const desired = { NotificationConfiguration: { TopicConfigurations: [] } };
    await expect(
      proof(S3, desired, { NotificationConfiguration: { QueueConfigurations: [queue], ...off } }, names)
    ).resolves.toEqual(names);
    await expect(
      proof(S3, desired, { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } } }, names)
    ).resolves.toEqual(names);
    await expect(proof(S3, desired, { NotificationConfiguration: off }, names)).resolves.toEqual([]);
    const declaresQueue = { NotificationConfiguration: { QueueConfigurations: [queue] } };
    // S3 generates the target's `Id` (go-to-k/cdkd#8453).
    const heldQueue = { ...queue, Id: 'generated-id' };
    await expect(
      proof(S3, declaresQueue, { NotificationConfiguration: { QueueConfigurations: [heldQueue], ...off } }, names)
    ).resolves.toEqual([]);
  });

  it('a GlobalTable StreamSpecification the template omits is not compared with the implied one', async () => {
    const desired = { TableName: 't', Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }] };
    const live = { ...desired, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } };
    await expect(
      proof('AWS::DynamoDB::GlobalTable', desired, live, ['StreamSpecification'])
    ).resolves.toEqual([]);
  });
});
