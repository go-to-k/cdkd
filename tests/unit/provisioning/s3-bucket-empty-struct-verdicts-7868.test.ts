import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * Every `AWS::S3::Bucket` nested struct a template can declare EMPTY (`{}`)
 * gets the answer CloudFormation gives (go-to-k/cdkd#7868).
 *
 * The population is derived from the schema fixture: every object struct
 * whose definition has no `required` member (one with a required member is
 * refused before any call by `nested-required.ts`). Each struct needs a
 * verdict in `S3_EMPTY_STRUCT_VERDICTS` and a row below, and each row is
 * driven through `create()` and a template-path `update()`:
 *
 * - `refuse`: both throw before any AWS write; a state replay
 *   (`replayingState`, on create and update) and `drift --revert`
 *   (`desiredFromAwsReadback`) warn instead and still deploy.
 * - `forward`: the request carries the struct, empty.
 * - `filled`: the request carries the row's measured CloudFormation default.
 */

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

// CreateBucket goes through its own S3Client (issue #4639); forward it to the
// shared double, so every S3 call is counted.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import {
  type EmptyStruct,
  S3_EMPTY_STRUCT_VERDICTS,
} from '../../../src/provisioning/providers/s3-bucket/empty-structs.js';
import {
  CFN_ENFORCED_TYPES,
  enforcedNestedRequired,
} from '../../../src/provisioning/nested-required.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'bucket-7868';

type Bag = Record<string, unknown>;
type Input = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Row {
  /** The deployed template's properties. */
  v1: Bag;
  /** The same with the struct emptied. */
  v2: Bag;
  /** The command carrying the struct, and where in its input. */
  wire: [command: string, read: (input: Input) => unknown];
  /** A `filled` row's request, per path. */
  filled?: { update: unknown; create: unknown };
  /**
   * A `refuse` row: what a replay sends at `wire` -- the request a pre-fix
   * binary sent for the same record (`undefined`: the struct is left out).
   */
  replayed?: unknown;
}

const ret = { Mode: 'GOVERNANCE', Days: 1 };
const lock = (cfg: Bag): Bag => ({
  ObjectLockEnabled: true,
  ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', ...cfg },
});
const repl = (rule: Bag): Bag => ({
  VersioningConfiguration: { Status: 'Enabled' },
  ReplicationConfiguration: {
    Role: 'arn:aws:iam::123456789012:role/r',
    Rules: [
      {
        Id: 'r0',
        Status: 'Enabled',
        Priority: 1,
        Filter: {},
        Destination: { Bucket: 'arn:aws:s3:::dst' },
        DeleteMarkerReplication: { Status: 'Disabled' },
        ...rule,
      },
    ],
  },
});
const logging = (cfg: Bag): Bag => ({
  LoggingConfiguration: { DestinationBucketName: 'logs', ...cfg },
});
const site = (rule: Bag): Bag => ({
  WebsiteConfiguration: { IndexDocument: 'index.html', RoutingRules: [rule] },
});
const sse = (rule: Bag): Bag => ({
  BucketEncryption: { ServerSideEncryptionConfiguration: [rule] },
});
const replRule = (i: Input): Input => i.ReplicationConfiguration.Rules[0];
const keyFormat = (i: Input): Input =>
  i.BucketLoggingStatus.LoggingEnabled.TargetObjectKeyFormat;

const ROWS: Record<EmptyStruct, Row> = {
  'AnalyticsConfigurations[].StorageClassAnalysis': {
    v1: {
      AnalyticsConfigurations: [
        {
          Id: 'a1',
          StorageClassAnalysis: {
            DataExport: {
              OutputSchemaVersion: 'V_1',
              Destination: { BucketArn: 'arn:aws:s3:::dst', Format: 'CSV' },
            },
          },
        },
      ],
    },
    v2: { AnalyticsConfigurations: [{ Id: 'a1', StorageClassAnalysis: {} }] },
    wire: [
      'PutBucketAnalyticsConfigurationCommand',
      (i) => i.AnalyticsConfiguration.StorageClassAnalysis,
    ],
  },
  'BucketEncryption.ServerSideEncryptionConfiguration[]': {
    v1: sse({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' }, BucketKeyEnabled: true }),
    v2: sse({}),
    wire: ['PutBucketEncryptionCommand', (i) => i.ServerSideEncryptionConfiguration.Rules[0]],
  },
  'BucketEncryption.ServerSideEncryptionConfiguration[].BlockedEncryptionTypes': {
    replayed: undefined,
    v1: sse({
      ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
      BlockedEncryptionTypes: { EncryptionType: ['SSE-C'] },
    }),
    v2: sse({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' }, BlockedEncryptionTypes: {} }),
    wire: [
      'PutBucketEncryptionCommand',
      (i) => i.ServerSideEncryptionConfiguration.Rules[0].BlockedEncryptionTypes,
    ],
  },
  'LoggingConfiguration': {
    v1: logging({ LogFilePrefix: 'p/' }),
    v2: { LoggingConfiguration: {} },
    wire: ['PutBucketLoggingCommand', (i) => i.BucketLoggingStatus],
    // #7873: the bucket itself, with CloudFormation's empty prefix.
    filled: {
      update: { LoggingEnabled: { TargetBucket: BUCKET, TargetPrefix: '' } },
      create: { LoggingEnabled: { TargetBucket: BUCKET, TargetPrefix: '' } },
    },
  },
  'LoggingConfiguration.TargetObjectKeyFormat': {
    replayed: undefined,
    v1: logging({ TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'EventTime' } } }),
    v2: logging({ TargetObjectKeyFormat: {} }),
    wire: ['PutBucketLoggingCommand', keyFormat],
  },
  'LoggingConfiguration.TargetObjectKeyFormat.PartitionedPrefix': {
    v1: logging({
      TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'DeliveryTime' } },
    }),
    v2: logging({ TargetObjectKeyFormat: { PartitionedPrefix: {} } }),
    wire: ['PutBucketLoggingCommand', (i) => keyFormat(i).PartitionedPrefix],
  },
  'LoggingConfiguration.TargetObjectKeyFormat.SimplePrefix': {
    v1: logging({
      TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'DeliveryTime' } },
    }),
    v2: logging({ TargetObjectKeyFormat: { SimplePrefix: {} } }),
    wire: ['PutBucketLoggingCommand', (i) => keyFormat(i).SimplePrefix],
  },
  'NotificationConfiguration': {
    v1: { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } } },
    v2: { NotificationConfiguration: {} },
    wire: ['PutBucketNotificationConfigurationCommand', (i) => i.NotificationConfiguration],
  },
  'ObjectLockConfiguration': {
    replayed: { ObjectLockEnabled: 'Enabled' },
    v1: lock({ Rule: { DefaultRetention: ret } }),
    v2: { ObjectLockEnabled: true, ObjectLockConfiguration: {} },
    wire: ['PutObjectLockConfigurationCommand', (i) => i.ObjectLockConfiguration],
  },
  'ObjectLockConfiguration.Rule': {
    replayed: undefined,
    v1: lock({ Rule: { DefaultRetention: ret } }),
    v2: lock({ Rule: {} }),
    wire: ['PutObjectLockConfigurationCommand', (i) => i.ObjectLockConfiguration.Rule],
  },
  'ObjectLockConfiguration.Rule.DefaultRetention': {
    v1: lock({ Rule: { DefaultRetention: ret } }),
    v2: lock({ Rule: { DefaultRetention: {} } }),
    wire: [
      'PutObjectLockConfigurationCommand',
      (i) => i.ObjectLockConfiguration.Rule.DefaultRetention,
    ],
  },
  'ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold': {
    replayed: {},
    v1: lock({ Rule: { DefaultRetention: { ...ret, DefaultEventHold: { Days: 1 } } } }),
    v2: lock({ Rule: { DefaultRetention: { ...ret, DefaultEventHold: {} } } }),
    wire: [
      'PutObjectLockConfigurationCommand',
      (i) => i.ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold,
    ],
  },
  'OwnershipControls.Rules[]': {
    v1: { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerPreferred' }] } },
    v2: { OwnershipControls: { Rules: [{}] } },
    wire: ['PutBucketOwnershipControlsCommand', (i) => i.OwnershipControls.Rules[0]],
  },
  'PublicAccessBlockConfiguration': {
    v1: {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    },
    v2: { PublicAccessBlockConfiguration: {} },
    wire: ['PutPublicAccessBlockCommand', (i) => i.PublicAccessBlockConfiguration],
  },
  'ReplicationConfiguration.Rules[].DeleteMarkerReplication': {
    v1: repl({ DeleteMarkerReplication: { Status: 'Enabled' } }),
    v2: repl({ DeleteMarkerReplication: {} }),
    wire: ['PutBucketReplicationCommand', (i) => replRule(i).DeleteMarkerReplication],
  },
  'ReplicationConfiguration.Rules[].Filter': {
    v1: repl({ Filter: { Prefix: 'a/' } }),
    v2: repl({ Filter: {} }),
    wire: ['PutBucketReplicationCommand', (i) => replRule(i).Filter],
  },
  'ReplicationConfiguration.Rules[].Filter.And': {
    v1: repl({ Filter: { And: { Prefix: 'a/', TagFilters: [{ Key: 'k', Value: 'v' }] } } }),
    v2: repl({ Filter: { And: {} } }),
    wire: ['PutBucketReplicationCommand', (i) => replRule(i).Filter.And],
  },
  'ReplicationConfiguration.Rules[].SourceSelectionCriteria': {
    replayed: undefined,
    v1: repl({ SourceSelectionCriteria: { ReplicaModifications: { Status: 'Enabled' } } }),
    v2: repl({ SourceSelectionCriteria: {} }),
    wire: ['PutBucketReplicationCommand', (i) => replRule(i).SourceSelectionCriteria],
  },
  'WebsiteConfiguration': {
    v1: { WebsiteConfiguration: { IndexDocument: 'index.html' } },
    v2: { WebsiteConfiguration: {} },
    wire: ['PutBucketWebsiteCommand', (i) => i.WebsiteConfiguration],
  },
  'WebsiteConfiguration.RoutingRules[].RedirectRule': {
    replayed: {},
    v1: site({ RedirectRule: { HostName: 'example.com' } }),
    v2: site({ RedirectRule: {} }),
    wire: ['PutBucketWebsiteCommand', (i) => i.WebsiteConfiguration.RoutingRules[0].Redirect],
  },
  'WebsiteConfiguration.RoutingRules[].RoutingRuleCondition': {
    v1: site({ RedirectRule: { HostName: 'example.com' }, RoutingRuleCondition: { KeyPrefixEquals: 'docs/' } }),
    v2: site({ RedirectRule: { HostName: 'example.com' }, RoutingRuleCondition: {} }),
    wire: ['PutBucketWebsiteCommand', (i) => i.WebsiteConfiguration.RoutingRules[0].Condition],
  },
};

const schema = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-schemas/AWS-S3-Bucket.json', import.meta.url), 'utf8')
) as {
  propertyShapes: Record<string, string>;
  nestedRequired: Record<string, string[]>;
  nestedPropertyPaths: Record<string, string[]>;
};

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  // update()'s region guard reads the bucket's location.
  mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'GetBucketLocationCommand' ? { LocationConstraint: 'eu-west-1' } : {}
    )
  );
});

const sent = (): Array<{ name: string; input: Input }> =>
  mockSend.mock.calls.map(([c]) => ({
    name: (c as { constructor: { name: string } }).constructor.name,
    input: (c as { input: Input }).input,
  }));
const writes = (): string[] =>
  sent()
    .map((c) => c.name)
    .filter((n) => /^(Put|Delete|Create)/.test(n));

const update = (row: Row, context?: Bag): Promise<unknown> =>
  new S3BucketProvider().update(
    'B',
    BUCKET,
    RESOURCE_TYPE,
    { BucketName: BUCKET, ...structuredClone(row.v2) },
    { BucketName: BUCKET, ...structuredClone(row.v1) },
    context
  );
const create = (row: Row, context?: Bag): Promise<unknown> =>
  new S3BucketProvider().create(
    'B',
    RESOURCE_TYPE,
    { BucketName: BUCKET, ...structuredClone(row.v2) },
    context
  );
const wireOf = (row: Row): { found: boolean; value: unknown } => {
  const [command, read] = row.wire;
  const call = sent().find((c) => c.name === command);
  return call === undefined ? { found: false, value: undefined } : { found: true, value: read(call.input) };
};

describe('the population is every required-free object struct of the schema', () => {
  it('has exactly one verdict and one row per struct', () => {
    // The refusal of an emptied struct WITH a required member is
    // nested-required.ts's, which runs only for CFN_ENFORCED_TYPES.
    expect(CFN_ENFORCED_TYPES.has(RESOURCE_TYPE)).toBe(true);
    const derived = Object.entries(schema.propertyShapes)
      .filter(([path, shape]) => shape === 'object' && !enforcedNestedRequired(RESOURCE_TYPE)?.has(path.replaceAll('[]', '')))
      .map(([path]) => path)
      .sort();
    // A literal floor, so an emptied fixture cannot pass with no rows.
    expect(derived).toHaveLength(21);
    expect([...S3_EMPTY_STRUCT_VERDICTS.keys()].sort()).toEqual(derived);
    expect(Object.keys(ROWS).sort()).toEqual(derived);
  });

  it("lists every schema member of each refused struct, so the refusal reads them all", () => {
    for (const [path, verdict] of S3_EMPTY_STRUCT_VERDICTS) {
      if (verdict.kind !== 'refuse') continue;
      const [top, ...rest] = path.replaceAll('[]', '').split('.');
      const prefix = rest.length === 0 ? '' : `${rest.join('.')}.`;
      const children = (schema.nestedPropertyPaths[top!] ?? [])
        .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('.'))
        .map((p) => p.slice(prefix.length))
        .sort();
      expect(children.length).toBeGreaterThan(0);
      expect([...verdict.members].sort()).toEqual(children);
      const objectChildren = children.filter(
        (child) => schema.propertyShapes[`${path}.${child}`] === 'object'
      );
      expect([...verdict.objectMembers].sort()).toEqual(objectChildren);
    }
  });

  it('cites evidence for every verdict', () => {
    for (const verdict of S3_EMPTY_STRUCT_VERDICTS.values()) {
      expect(verdict.evidence).toMatch(/#\d+|schema/);
    }
  });
});

const entries = [...S3_EMPTY_STRUCT_VERDICTS].map(
  ([path, verdict]) => [path, verdict, ROWS[path]] as const
);
const struct = (path: string): string => path.split('.').at(-1)!.replace('[]', '');

/**
 * The struct's location in a row's bag, every list index 0. Every refusal
 * and warning names it (#7775's `BlockedEncryptionTypes` keeps its own
 * wording after it).
 */
const located = (path: string): string => path.replaceAll('[]', '[0]');

/** What the SDK serializes: an `undefined` member is never sent. */
const sentForm = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/** `row.v2` with the refused struct replaced by `value`. */
const withStruct = (row: Row, path: string, value: unknown): Row => {
  const v2 = structuredClone(row.v2);
  const segments = path.split('.');
  let node: Bag = v2;
  for (const [i, segment] of segments.entries()) {
    const key = segment.replace('[]', '');
    if (i === segments.length - 1) {
      node[key] = value;
    } else {
      const next = node[key];
      node = (segment.endsWith('[]') ? (next as Bag[])[0] : next) as Bag;
    }
  }
  return { ...row, v2 };
};

describe.each(entries.filter(([, v]) => v.kind === 'refuse'))(
  'refuse: %s: {}',
  (path, verdict, row) => {
    it('a template-path update throws before any write', async () => {
      await expect(update(row)).rejects.toThrow(located(path));
      expect(writes()).toEqual([]);
    });

    it('a template-path create throws before CreateBucket', async () => {
      await expect(create(row)).rejects.toThrow(located(path));
      expect(writes()).toEqual([]);
    });

    // The builders read only the schema's members, so an unknown key or a
    // null member reaches S3 as the empty struct. CloudFormation refuses both.
    const members = verdict.kind === 'refuse' ? verdict.members : [];
    it.each([
      ['an unknown key only', { Bogus: 1 }],
      ['a null member', { [members[0]!]: null }],
    ])('%s is refused too, on update and create', async (_label, value) => {
      const variant = withStruct(row, path, value);
      await expect(update(variant)).rejects.toThrow(located(path));
      await expect(create(variant)).rejects.toThrow(located(path));
      expect(writes()).toEqual([]);
    });

    // An object-typed MEMBER that is not an object indexes to `undefined`
    // in the builder too, so the struct reaches S3 empty or is left out.
    const objectMembers = verdict.kind === 'refuse' ? verdict.objectMembers : [];
    describe.each(objectMembers.flatMap((member) => [false, 0, '', 'x'].map((v) => [member, v])))(
      'an object member %s set to a non-object (%j)',
      (member, memberValue) => {
        it('is refused on a template-path update and create, before any write', async () => {
          const variant = withStruct(row, path, { [member as string]: memberValue });
          await expect(update(variant)).rejects.toThrow(located(path));
          await expect(create(variant)).rejects.toThrow(located(path));
          expect(writes()).toEqual([]);
        });
      }
    );

    // ...and beside a valid sibling too: the builder still drops it.
    describe.each(
      objectMembers.length < 2
        ? []
        : objectMembers.map((member) => [member, objectMembers.find((m) => m !== member)!])
    )('an object member %s set to a non-object beside a valid %s', (member, sibling) => {
      it('is refused on a template-path update and create, before any write', async () => {
        const validSibling =
          sibling === 'SimplePrefix' || sibling === 'PartitionedPrefix'
            ? {}
            : { Status: 'Enabled' };
        const variant = withStruct(row, path, { [member]: false, [sibling]: validSibling });
        await expect(update(variant)).rejects.toThrow(`${located(path)}.${member} is not an object`);
        await expect(create(variant)).rejects.toThrow(`${located(path)}.${member} is not an object`);
        expect(writes()).toEqual([]);
      });
    });

    // An object member missing one of ITS required members (`{}`, or the
    // member `null`) is skipped by the builder too. `nested-required.ts`
    // counts a `null` as present and never runs on a replay, so the refusal
    // must cover both shapes on every path. Derived from the schema.
    const requiredShapes = objectMembers.flatMap((member) =>
      (schema.nestedRequired[`${path.replaceAll('[]', '')}.${member}`] ?? []).flatMap((req) => [
        [member, req, {}],
        [member, req, { [req]: null }],
      ])
    ) as Array<[string, string, Bag]>;
    describe.each(requiredShapes)(
      'an object member %s without its required %s (%j)',
      (member, req, memberValue) => {
        const variants = [
          withStruct(row, path, { [member]: memberValue }),
          ...objectMembers
            .filter((m) => m !== member)
            .map((sibling) =>
              withStruct(row, path, {
                [member]: memberValue,
                [sibling]: sibling.endsWith('Prefix') ? {} : { Status: 'Enabled' },
              })
            ),
        ];

        it('is refused on a template-path update and create, before any write', async () => {
          for (const variant of variants) {
            await expect(update(variant)).rejects.toThrow(`${located(path)}.${member} has no ${req}`);
            await expect(create(variant)).rejects.toThrow(`${located(path)}.${member} has no ${req}`);
          }
          expect(writes()).toEqual([]);
        });

        it.each([
          ['a replayed update', { replayingState: true }, 'update'],
          ['drift --revert', { desiredFromAwsReadback: true }, 'update'],
          ['a replayed create', { replayingState: true }, 'create'],
        ] as const)('%s warns and still deploys', async (_label, context, mode) => {
          for (const variant of variants) {
            await (mode === 'update' ? update(variant, context) : create(variant, context));
          }
          expect(writes()).toContain(row.wire[0]);
          const warned = childLogger.warn.mock.calls.map(([m]) => String(m)).join('\n');
          expect(warned).toContain(located(path));
        });
      }
    );

    it('derives a required-member case for every refuse row that has one', () => {
      if (path === 'ReplicationConfiguration.Rules[].SourceSelectionCriteria') {
        expect(requiredShapes.length).toBe(4);
      }
    });

    // A non-object reads no member either, so it reached S3 as the empty
    // struct or was left out. CloudFormation refuses it by schema.
    describe.each([[[]], ['x'], [true], [false], [0]])('a non-object (%j)', (value) => {
      const variant = withStruct(row, path, value);

      it('is refused on a template-path update and create, before any write', async () => {
        await expect(update(variant)).rejects.toThrow(located(path));
        await expect(create(variant)).rejects.toThrow(located(path));
        expect(writes()).toEqual([]);
      });

      it.each([
        ['a replayed update', () => update(variant, { replayingState: true })],
        ['drift --revert', () => update(variant, { desiredFromAwsReadback: true })],
        ['a replayed create', () => create(variant, { replayingState: true })],
      ])('%s warns instead of throwing', async (_label, run) => {
        await run();
        const warned = childLogger.warn.mock.calls.map(([m]) => String(m)).join('\n');
        expect(warned).toContain(located(path));
      });
    });

    it.each([
      ['a replayed update', () => update(row, { replayingState: true })],
      ['drift --revert', () => update(row, { desiredFromAwsReadback: true })],
      ['a replayed create', () => create(row, { replayingState: true })],
    ])('%s warns and sends what a pre-fix binary sent', async (_label, run) => {
      await run();
      const { found, value } = wireOf(row);
      expect(found).toBe(true);
      expect('replayed' in row).toBe(true);
      expect(sentForm(value)).toStrictEqual(row.replayed);
      const warned = childLogger.warn.mock.calls.map(([m]) => String(m)).join('\n');
      expect(warned).toContain(located(path));
    });
  }
);

it('names the list index of the refused struct', async () => {
  const row = ROWS['ReplicationConfiguration.Rules[].SourceSelectionCriteria'];
  const v2 = structuredClone(row.v2) as { ReplicationConfiguration: { Rules: Bag[] } };
  const [first] = v2.ReplicationConfiguration.Rules;
  v2.ReplicationConfiguration.Rules = [
    { ...first, SourceSelectionCriteria: { ReplicaModifications: { Status: 'Enabled' } } },
    { ...first, Id: 'r1', Priority: 2, SourceSelectionCriteria: {} },
  ];
  await expect(update({ ...row, v2 })).rejects.toThrow(
    'ReplicationConfiguration.Rules[1].SourceSelectionCriteria is empty'
  );
});

describe.each(entries.filter(([, v]) => v.kind === 'forward'))(
  'forward: %s: {}',
  (_path, _verdict, row) => {
    it.each([
      ['update', () => update(row)],
      ['create', () => create(row)],
    ])('%s sends the empty struct', async (_label, run) => {
      await run();
      const { found, value } = wireOf(row);
      expect(found).toBe(true);
      expect(value).toBeDefined();
      expect(sentForm(value)).toStrictEqual({});
    });
  }
);

describe.each(entries.filter(([, v]) => v.kind === 'filled'))(
  'filled: %s: {}',
  (_path, _verdict, row) => {
    it.each([
      ['update', () => update(row), 'update'],
      ['create', () => create(row), 'create'],
    ] as const)("%s sends CloudFormation's default", async (_label, run, mode) => {
      await run();
      const { found, value } = wireOf(row);
      expect(found).toBe(true);
      expect(sentForm(value)).toStrictEqual(row.filled![mode]);
    });
  }
);

describe('TargetObjectKeyFormat: {} with no DestinationBucketName', () => {
  // No destination logs to the bucket itself (#7873); the empty key format
  // is still refused before any write, on both paths.
  const row: Row = {
    v1: { LoggingConfiguration: { DestinationBucketName: 'logs' } },
    v2: { LoggingConfiguration: { TargetObjectKeyFormat: {} } },
    wire: ['PutBucketLoggingCommand', (i) => i],
  };

  it('a template-path create refuses it before CreateBucket', async () => {
    await expect(create(row)).rejects.toThrow('TargetObjectKeyFormat is empty');
    expect(writes()).toEqual([]);
  });

  it('a template-path update refuses it before any write', async () => {
    await expect(update(row)).rejects.toThrow('TargetObjectKeyFormat is empty');
    expect(writes()).toEqual([]);
  });
});
