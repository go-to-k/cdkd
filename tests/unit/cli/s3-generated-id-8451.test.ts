/**
 * go-to-k/cdkd#8451 / #8453: an S3 lifecycle rule declared without an `Id`,
 * and every notification target (the CloudFormation target has no `Id`
 * member), read back with the `Id` S3 generated. Every comparison of a
 * declared item with a read one accepts that `Id` through one rule
 * (`s3-bucket/generated-ids.ts`), while any other differing member still
 * differs:
 *
 * - `cdkd import` (pending changes) and `cdkd drift` with no observed
 *   baseline, through the S3 pair canonicalizer;
 * - the deploy's settle proof after an update (`unsettledAfterUpdate`).
 *
 * The cases are generated over every list that carries a generated `Id`.
 */
import { describe, expect, it } from 'vite-plus/test';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

type Bag = Record<string, unknown>;
const S3 = 'AWS::S3::Bucket';
const region = 'us-east-1';
const logger = new ConsoleLogger('error', false);
const provider = new S3BucketProvider();

/** One list per position S3 generates an `Id` in: [property, list key, declared item, changed member]. */
const LISTS: ReadonlyArray<[string, string, Bag, [string, unknown]]> = [
  [
    'LifecycleConfiguration',
    'Rules',
    { Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 },
    ['ExpirationInDays', 31],
  ],
  [
    'NotificationConfiguration',
    'TopicConfigurations',
    { Topic: 'arn:aws:sns:us-east-1:000000000000:t', Event: 's3:ObjectCreated:*' },
    ['Event', 's3:ObjectRemoved:*'],
  ],
  [
    'NotificationConfiguration',
    'QueueConfigurations',
    { Queue: 'arn:aws:sqs:us-east-1:000000000000:q', Event: 's3:ObjectCreated:*' },
    ['Queue', 'arn:aws:sqs:us-east-1:000000000000:other'],
  ],
  [
    'NotificationConfiguration',
    'LambdaConfigurations',
    {
      Function: 'arn:aws:lambda:us-east-1:000000000000:function:f',
      Event: 's3:ObjectCreated:*',
      Filter: { S3Key: { Rules: [{ Name: 'prefix', Value: 'in/' }] } },
    },
    ['Event', 's3:ObjectCreated:Put'],
  ],
];

/** The bag `readCurrentState` reports for `item` held with S3's generated `Id`. */
function held(property: string, listKey: string, item: Bag): Bag {
  const block: Bag = { [listKey]: [{ Id: 'generated-by-s3', ...item }] };
  if (property === 'NotificationConfiguration') {
    block['EventBridgeConfiguration'] = { EventBridgeEnabled: false };
  }
  return { BucketName: 'b', [property]: block };
}

function declared(property: string, listKey: string, item: Bag): Bag {
  return { BucketName: 'b', [property]: { [listKey]: [item] } };
}

function record(properties: Bag, observed?: Bag): ResourceState {
  return {
    physicalId: 'b',
    resourceType: S3,
    provisionedBy: 'sdk',
    properties,
    attributes: {},
    dependencies: [],
    ...(observed !== undefined && { observedProperties: observed }),
  } as ResourceState;
}

async function drift(resource: ResourceState, aws: Bag): Promise<DriftOutcome> {
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws,
    provider,
    logicalId: 'B',
    outcomes,
    logger,
    producerRegions: { regions: [region], complete: true },
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
  });
  return outcomes[0]!;
}

function settleProof(desired: Bag, live: Bag, name: string): Promise<string[]> {
  return unsettledAfterUpdate({
    provider: Object.assign(Object.create(provider) as ResourceProvider, {
      readCurrentState: async () => live,
    }),
    logicalId: 'B',
    physicalId: 'b',
    resourceType: S3,
    recordedProperties: {},
    names: new Set([name]),
    desired,
  });
}

describe.each(LISTS)('%s.%s: the Id S3 generated', (property, listKey, item, [member, other]) => {
  const template = declared(property, listKey, item);
  const same = held(property, listKey, item);
  const changed = held(property, listKey, { ...item, [member]: other });

  it('import records no pending change for the template item S3 holds', async () => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'B',
      resource: record(template),
      provider,
      observed: same,
    });
    expect(outcome.recorded).toEqual([]);
    expect(outcome.properties).toEqual(template);
  });

  it('import still records a differing member', async () => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'B',
      resource: record(template),
      provider,
      observed: changed,
    });
    expect(outcome.recorded).toEqual([property]);
  });

  it('drift with no observed baseline is clean, and reports a differing member', async () => {
    expect((await drift(record(template), same)).kind).toBe('clean');
    const outcome = await drift(record(template), changed);
    expect(outcome.kind).toBe('drifted');
    const paths = outcome.kind === 'drifted' ? outcome.changes.map((c) => c.path) : [];
    expect(paths.some((p) => p.startsWith(property))).toBe(true);
    expect(paths.some((p) => /\.Id$/.test(p))).toBe(false);
  });

  it('an observed baseline holding the generated Id is unaffected', async () => {
    expect((await drift(record(template, same), same)).kind).toBe('clean');
    const renamed = held(property, listKey, item);
    ((renamed[property] as Bag)[listKey] as Bag[])[0]!['Id'] = 'renamed';
    // A lifecycle rule matching the template is healed whatever its `Id`
    // (the own-write heal, go-to-k/cdkd#6609); a notification is compared.
    expect((await drift(record(template, same), renamed)).kind).toBe(
      property === 'LifecycleConfiguration' ? 'clean' : 'drifted'
    );
  });

  it('the settle proof settles on the generated Id and not on a differing member', async () => {
    await expect(settleProof(template, same, property)).resolves.toEqual([]);
    await expect(settleProof(template, changed, property)).resolves.toEqual([property]);
    const extra = held(property, listKey, item);
    ((extra[property] as Bag)[listKey] as Bag[]).push({ Id: 'other', ...item });
    await expect(settleProof(template, extra, property)).resolves.toEqual([property]);
  });
});

describe('a notification target declared with an Id S3 does not hold', () => {
  it('stays unsettled', async () => {
    const [property, listKey, item] = LISTS[2]!;
    const template = declared(property, listKey, { ...item, Id: 'mine' });
    await expect(
      settleProof(template, held(property, listKey, item), property)
    ).resolves.toEqual([property]);
  });
});

describe('the baseline takes a generated Id only from the item S3 holds as declared', () => {
  it('a rule deleted out of band before an Id-named one lends that rule no Id (S3 refuses duplicates)', async () => {
    const { adoptGeneratedIds } = await import(
      '../../../src/provisioning/providers/s3-bucket/generated-ids.js'
    );
    const a = { Status: 'Enabled', Prefix: 'a/', ExpirationInDays: 1 };
    const b = { Id: 'b', Status: 'Enabled', Prefix: 'b/', ExpirationInDays: 2 };
    const baseline = { LifecycleConfiguration: { Rules: [a, b] } };
    const aws = { LifecycleConfiguration: { Rules: [b] } };
    expect(adoptGeneratedIds(baseline, aws)).toBe(baseline);
    const held = { LifecycleConfiguration: { Rules: [{ Id: 'gen', ...a }, b] } };
    expect(adoptGeneratedIds(baseline, held)).toEqual(held);
  });

  it('an Id another declared item names is never adopted (a reorder out of band)', async () => {
    const { adoptGeneratedIds } = await import(
      '../../../src/provisioning/providers/s3-bucket/generated-ids.js'
    );
    const a = { Status: 'Enabled', Prefix: 'a/', ExpirationInDays: 1 };
    const b = { Id: 'x', Status: 'Enabled', Prefix: 'a/', ExpirationInDays: 1 };
    const baseline = { LifecycleConfiguration: { Rules: [a, b] } };
    // AWS holds B first: position 0 is A's content under B's Id.
    const aws = { LifecycleConfiguration: { Rules: [b, { Id: 'gen', ...a }] } };
    expect(adoptGeneratedIds(baseline, aws)).toBe(baseline);
  });
});

describe('a quoted scalar in the template still takes the generated Id (go-to-k/cdkd#8430)', () => {
  it('drift with no observed baseline is clean for `ExpirationInDays: "30"` read back as 30', async () => {
    const template = declared('LifecycleConfiguration', 'Rules', {
      Status: 'Enabled',
      Prefix: 'logs/',
      ExpirationInDays: '30',
    });
    const read = held('LifecycleConfiguration', 'Rules', {
      Status: 'Enabled',
      Prefix: 'logs/',
      ExpirationInDays: 30,
    });
    expect((await drift(record(template), read)).kind).toBe('clean');
  });
});
