/**
 * go-to-k/cdkd#8445: the settle proof after an update (`unsettledAfterUpdate`)
 * over an INDEPENDENT readback. The real S3 writer sends each declared
 * sub-configuration to a fake S3 that stores the request, and the real reader
 * reads it back: a value the writer sends only respelled settles; a value it
 * drops or substitutes (`ExpirationInDays: 0`, two conflicting spellings), or
 * one AWS then holds differently, stays unsettled.
 */
import { describe, it, expect, beforeEach } from 'vite-plus/test';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import {
  lifecycleMatchesDeclared,
  lifecycleSettleTarget,
} from '../../../src/provisioning/providers/s3-bucket/lifecycle-baseline.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

setAwsClients(new AwsClients({ region: 'us-east-1' }));

type Bag = Record<string, unknown>;

/** What the fake S3 holds, keyed by sub-configuration (and item `Id`). */
let held: Map<string, unknown>;

const LIST: Readonly<Record<string, [prefix: string, listKey: string]>> = {
  ListBucketInventoryConfigurationsCommand: ['inv:', 'InventoryConfigurationList'],
  ListBucketAnalyticsConfigurationsCommand: ['an:', 'AnalyticsConfigurationList'],
  ListBucketIntelligentTieringConfigurationsCommand: ['it:', 'IntelligentTieringConfigurationList'],
};

async function send(command: { constructor: { name: string }; input: Bag }): Promise<unknown> {
  const { input } = command;
  switch (command.constructor.name) {
    case 'PutBucketLifecycleConfigurationCommand': {
      // What S3 itself does to a stored rule: it generates a missing `ID`,
      // and holds object sizes as numbers.
      const lc = structuredClone(input['LifecycleConfiguration']) as { Rules: Bag[] };
      for (const r of lc.Rules) {
        r['ID'] ??= 'generated-id';
        const filter = r['Filter'] as Bag | undefined;
        for (const key of ['ObjectSizeGreaterThan', 'ObjectSizeLessThan']) {
          if (filter?.[key] !== undefined) filter[key] = Number(filter[key]);
        }
      }
      held.set('lc', lc);
      return {};
    }
    case 'GetBucketLifecycleConfigurationCommand': {
      const lc = held.get('lc');
      if (lc === undefined) throw Object.assign(new Error('none'), { name: 'NoSuchLifecycleConfiguration' });
      return structuredClone(lc);
    }
    case 'PutBucketInventoryConfigurationCommand':
      held.set(`inv:${String(input['Id'])}`, structuredClone(input['InventoryConfiguration']));
      return {};
    case 'PutBucketAnalyticsConfigurationCommand':
      held.set(`an:${String(input['Id'])}`, structuredClone(input['AnalyticsConfiguration']));
      return {};
    case 'PutBucketIntelligentTieringConfigurationCommand':
      held.set(`it:${String(input['Id'])}`, structuredClone(input['IntelligentTieringConfiguration']));
      return {};
    default: {
      const list = LIST[command.constructor.name];
      if (list === undefined) return {};
      const [prefix, listKey] = list;
      const items = [...held].filter(([key]) => key.startsWith(prefix)).map(([, v]) => structuredClone(v));
      return { [listKey]: items, IsTruncated: false };
    }
  }
}

function newProvider(): S3BucketProvider {
  const provider = new S3BucketProvider();
  provider.s3Client = { send, config: { region: async () => 'us-east-1' } } as unknown as S3BucketProvider['s3Client'];
  return provider;
}

/** Write `bag`'s sub-configurations through the real writer; read them back through the real reader. */
async function roundTrip(provider: S3BucketProvider, bag: Bag): Promise<Bag> {
  const live: Bag = {};
  const lc = bag['LifecycleConfiguration'] as { Rules: Bag[] } | undefined;
  if (lc !== undefined) await provider.applyLifecycleConfiguration('b', lc, () => {});
  const lists: Array<[string, (c: Bag[]) => Promise<unknown>]> = [
    ['InventoryConfigurations', (c) => provider.applyInventoryConfigurations('b', c, () => {})],
    ['AnalyticsConfigurations', (c) => provider.applyAnalyticsConfigurations('b', c, () => {})],
    ['IntelligentTieringConfigurations', (c) => provider.applyIntelligentTieringConfigurations('b', c, () => {})],
  ];
  for (const [key, apply] of lists) if (bag[key] !== undefined) await apply(bag[key] as Bag[]);
  return live;
}

async function read(provider: S3BucketProvider, names: string[]): Promise<Bag> {
  const live: Bag = {};
  for (const name of names) {
    if (name === 'LifecycleConfiguration') live[name] = await provider.readLifecycle('b');
    if (name === 'InventoryConfigurations') live[name] = await provider.readInventoryList('b');
    if (name === 'AnalyticsConfigurations') live[name] = await provider.readAnalyticsList('b');
    if (name === 'IntelligentTieringConfigurations') live[name] = await provider.readIntelligentTieringList('b');
  }
  return live;
}

function proof(provider: S3BucketProvider, desired: Bag, live: Bag, names: string[]): Promise<string[]> {
  return unsettledAfterUpdate({
    provider: Object.assign(Object.create(provider) as ResourceProvider, {
      readCurrentState: async () => live,
    }),
    logicalId: 'B',
    physicalId: 'b',
    resourceType: 'AWS::S3::Bucket',
    recordedProperties: {},
    names: new Set(names),
    desired,
  });
}

/** Change the first number (else string other than an `Id`) nested under `value`, in place. */
function perturb(value: unknown, depth = 0): boolean {
  if (Array.isArray(value)) return value.some((item) => perturb(item, depth + 1));
  if (typeof value !== 'object' || value === null || value instanceof Date) return false;
  const bag = value as Bag;
  for (const [key, member] of Object.entries(bag)) {
    if (typeof member === 'number' && depth > 0) {
      bag[key] = member + 1;
      return true;
    }
  }
  for (const [key, member] of Object.entries(bag)) {
    if (typeof member === 'object' && perturb(member, depth + 1)) return true;
  }
  for (const [key, member] of Object.entries(bag)) {
    if (typeof member === 'string' && !/^(ID|Id)$/.test(key) && depth > 0) {
      bag[key] = `${member}-changed`;
      return true;
    }
  }
  return false;
}

const rule = (extra: Bag): Bag => ({ Id: 'r', Status: 'Enabled', Prefix: 'logs/', ...extra });
const lifecycle = (...rules: Bag[]): Bag => ({ LifecycleConfiguration: { Rules: rules } });

/** Declarations the writer sends respelled only: each settles. */
const EQUIVALENT: ReadonlyArray<[string, Bag]> = [
  ['a false delete marker', lifecycle(rule({ ExpirationInDays: 30, ExpiredObjectDeleteMarker: false }))],
  ['a rule without Status or Id', lifecycle({ Prefix: 'logs/', ExpirationInDays: 30 })],
  ['the Days transition alias', lifecycle(rule({ Transitions: [{ Days: 30, StorageClass: 'GLACIER' }] }))],
  ['the singular Transition', lifecycle(rule({ Transition: { TransitionInDays: 30, StorageClass: 'GLACIER' } }))],
  ['the legacy noncurrent scalar', lifecycle(rule({ NoncurrentVersionExpirationInDays: 7 }))],
  [
    'a legacy scalar equal to the object',
    lifecycle(rule({ NoncurrentVersionExpirationInDays: 7, NoncurrentVersionExpiration: { NoncurrentDays: 7 } })),
  ],
  ['the cdkd Expiration object', lifecycle(rule({ Expiration: { Days: 30 } }))],
  ['a quoted object size', lifecycle({ Id: 'big', Status: 'Enabled', ExpirationInDays: 30, Filter: { ObjectSizeGreaterThan: '1048576' } })],
  [
    'an inventory with the Schedule spelling and defaults',
    {
      InventoryConfigurations: [
        { Id: 'inv', Destination: { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' }, Schedule: { Frequency: 'Daily' } },
      ],
    },
  ],
  [
    'an analytics export',
    {
      AnalyticsConfigurations: [
        {
          Id: 'an',
          StorageClassAnalysis: {
            DataExport: { OutputSchemaVersion: 'V_1', Destination: { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' } },
          },
        },
      ],
    },
  ],
  [
    'an intelligent tiering configuration',
    {
      IntelligentTieringConfigurations: [
        { Id: 'it', Status: 'Enabled', Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }] },
      ],
    },
  ],
];

/** Declarations the writer drops or substitutes a member of: each stays unsettled. */
const LOSSY: ReadonlyArray<[string, Bag]> = [
  [
    'ExpirationInDays: 0 beside an abort action',
    lifecycle(rule({ ExpirationInDays: 0, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } })),
  ],
  [
    'a day count and a date',
    lifecycle(rule({ ExpirationInDays: 30, ExpirationDate: '2030-01-01T00:00:00.000Z' })),
  ],
  [
    'a legacy noncurrent scalar naming other days',
    lifecycle(rule({ NoncurrentVersionExpirationInDays: 7, NoncurrentVersionExpiration: { NoncurrentDays: 30 } })),
  ],
  [
    'an inventory Schedule naming another frequency',
    {
      InventoryConfigurations: [
        {
          Id: 'inv',
          Destination: { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' },
          ScheduleFrequency: 'Daily',
          Schedule: { Frequency: 'Weekly' },
        },
      ],
    },
  ],
  [
    'a legacy noncurrent scalar the wire cannot read beside the object',
    lifecycle(rule({ NoncurrentVersionExpirationInDays: 'x', NoncurrentVersionExpiration: { NewerNoncurrentVersions: 2 } })),
  ],
  [
    'two transition spellings naming other days',
    lifecycle(rule({ Transitions: [{ TransitionInDays: 30, Days: 60, StorageClass: 'GLACIER' }] })),
  ],
];

describe('settle proof over the real S3 writer and reader (go-to-k/cdkd#8445)', () => {
  beforeEach(() => {
    held = new Map();
  });

  it.each(EQUIVALENT)('%s settles once S3 holds what was sent', async (_label, bag) => {
    const provider = newProvider();
    await roundTrip(provider, bag);
    const names = Object.keys(bag);
    await expect(proof(provider, bag, await read(provider, names), names)).resolves.toEqual([]);
  });

  it.each(EQUIVALENT)('%s stays unsettled when S3 holds a nested value differently', async (_label, bag) => {
    const provider = newProvider();
    await roundTrip(provider, bag);
    expect([...held.values()].some((value) => perturb(value))).toBe(true);
    const names = Object.keys(bag);
    await expect(proof(provider, bag, await read(provider, names), names)).resolves.toEqual(names);
  });

  it.each(LOSSY)('%s stays unsettled: the writer did not send it as declared', async (_label, bag) => {
    const provider = newProvider();
    await roundTrip(provider, bag);
    const names = Object.keys(bag);
    await expect(proof(provider, bag, await read(provider, names), names)).resolves.toEqual(names);
  });

  it('the shared sent fold settles lifecycle without the provider verdict', async () => {
    // The S3 verdict decides LifecycleConfiguration first; with it withdrawn,
    // the fold alone must still settle a respelled rule and keep a lossy one.
    const provider = newProvider();
    const noVerdict = (p: S3BucketProvider): S3BucketProvider =>
      Object.assign(Object.create(p) as S3BucketProvider, { unsettledValueSettled: () => undefined });
    const respelled = lifecycle(rule({ Transition: { TransitionInDays: 30, StorageClass: 'GLACIER' } }));
    await roundTrip(provider, respelled);
    const names = ['LifecycleConfiguration'];
    await expect(proof(noVerdict(provider), respelled, await read(provider, names), names)).resolves.toEqual([]);
    held = new Map();
    const lossy = LOSSY[0]![1];
    await roundTrip(provider, lossy);
    await expect(proof(noVerdict(provider), lossy, await read(provider, names), names)).resolves.toEqual(names);
  });
});

describe('the post-write capture target for a lossy rule (go-to-k/cdkd#8445)', () => {
  // The fold leaves these rules as declared for the comparisons that judge the
  // template. The capture after the Put waits for what the Put SENT, so it is
  // never satisfied by a stale first read.
  const abort = { AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } };
  it.each([
    ['ExpirationInDays: 0', rule({ ExpirationInDays: 0, ...abort }), rule({ ...abort })],
    [
      'a day count and a date',
      rule({ ExpirationInDays: 30, ExpirationDate: '2030-01-01T00:00:00.000Z' }),
      rule({ ExpirationInDays: 30 }),
    ],
    [
      'a legacy noncurrent scalar naming other days',
      rule({ NoncurrentVersionExpirationInDays: 7, NoncurrentVersionExpiration: { NoncurrentDays: 30 } }),
      rule({ NoncurrentVersionExpiration: { NoncurrentDays: 30 } }),
    ],
  ])('%s: the capture waits for what was sent', async (_label, declared, sent) => {
    const provider = newProvider();
    await roundTrip(provider, lifecycle(declared));
    const target = lifecycleSettleTarget('put', lifecycle(declared), () => {});
    expect(target?.kind).toBe('present');
    const live = await provider.readLifecycle('b');
    expect(target?.kind === 'present' && lifecycleMatchesDeclared(live, target.expected)).toBe(true);
    // A stale read of another configuration never satisfies it.
    const stale = { Rules: [{ ID: 'r', Status: 'Enabled', Prefix: 'logs/', Expiration: { Days: 7 } }] };
    held.set('lc', stale);
    const staleLive = await provider.readLifecycle('b');
    expect(target?.kind === 'present' && lifecycleMatchesDeclared(staleLive, target.expected)).toBe(false);
    // And the settle proof still keeps the template's dropped member visible.
    held = new Map();
    await roundTrip(provider, lifecycle(declared));
    // The target is exactly the one a template declaring only the sent shape gets.
    expect(target).toEqual({ ...lifecycleSettleTarget('put', lifecycle(sent), () => {}), onUnsettled: target?.onUnsettled });
    await expect(
      proof(provider, lifecycle(declared), { LifecycleConfiguration: live }, ['LifecycleConfiguration'])
    ).resolves.toEqual(['LifecycleConfiguration']);
  });
});
