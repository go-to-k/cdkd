import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * `AWS::S3::Bucket` `LoggingConfiguration` without `DestinationBucketName`
 * logs to the bucket itself, as CloudFormation does (go-to-k/cdkd#7873).
 *
 * Measured on CloudFormation (us-west-2, stacks `b7-fix-7873-*`):
 * - create with `{}` -> `TargetBucket: <itself>, TargetPrefix: ""`;
 * - create with `{LogFilePrefix: x/}` -> itself, `x/`;
 * - create with `{TargetObjectKeyFormat: {PartitionedPrefix: {...}}}` ->
 *   itself, `""`, the key format;
 * - update `{LogFilePrefix: x/}` -> `{LogFilePrefix: y/}` -> itself, `y/`;
 * - update `{TargetObjectKeyFormat}` -> `{}` -> itself, `""`, no key format;
 * - update `{}` -> block removed -> logging off;
 * - create with `DestinationBucketName: ''` -> refused (S3: "The specified
 *   bucket is not valid").
 *
 * The input space is every combination of the block's members (destination
 * absent / named / blank, prefix absent / set, key format absent / simple /
 * partitioned) plus the absent block, each driven through every entry point
 * that reads it: a template create and update, a state replay of each
 * (`replayingState`) and `drift --revert` (`desiredFromAwsReadback`). The
 * expected request comes from `cfnRequest` below, written from the
 * measurements, not from the builder.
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
import { readLogging } from '../../../src/provisioning/providers/s3-bucket/read-state.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TYPE = 'AWS::S3::Bucket';
const BUCKET = 'bucket-7873';
type Bag = Record<string, unknown>;
type Status = Record<string, unknown>;

/** Every combination of the block's members, the absent block first. */
const DESTINATIONS = [undefined, 'logs', ''] as const;
const PREFIXES = [undefined, 'p/'] as const;
const KEY_FORMATS = [
  undefined,
  { SimplePrefix: {} },
  { PartitionedPrefix: { PartitionDateSource: 'DeliveryTime' } },
] as const;
const BLOCKS: Array<Bag | undefined> = [
  undefined,
  ...DESTINATIONS.flatMap((dest) =>
    PREFIXES.flatMap((prefix) =>
      KEY_FORMATS.map((keyFormat) => ({
        ...(dest !== undefined && { DestinationBucketName: dest }),
        ...(prefix !== undefined && { LogFilePrefix: prefix }),
        ...(keyFormat !== undefined && { TargetObjectKeyFormat: structuredClone(keyFormat) }),
      }))
    )
  ),
];

/**
 * What CloudFormation sends for `block`: `undefined` = refused, `{}` = logging
 * off, else the enabled status with the bucket itself as the default target.
 */
function cfnRequest(block: Bag | undefined): Status | undefined {
  if (block === undefined) return {};
  if (block['DestinationBucketName'] === '') return undefined;
  return {
    LoggingEnabled: {
      TargetBucket: (block['DestinationBucketName'] as string | undefined) ?? BUCKET,
      TargetPrefix: (block['LogFilePrefix'] as string | undefined) ?? '',
      ...(block['TargetObjectKeyFormat'] !== undefined && {
        TargetObjectKeyFormat: block['TargetObjectKeyFormat'],
      }),
    },
  };
}

const PREVIOUS: Bag = { DestinationBucketName: 'old-logs', LogFilePrefix: 'old/' };

const props = (block: Bag | undefined): Bag => ({
  BucketName: BUCKET,
  ...(block !== undefined && { LoggingConfiguration: structuredClone(block) }),
});

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'GetBucketLocationCommand' ? { LocationConstraint: 'eu-west-1' } : {}
    )
  );
});

const calls = (): Array<{ name: string; input: Bag }> =>
  mockSend.mock.calls.map(([c]) => ({
    name: (c as { constructor: { name: string } }).constructor.name,
    input: (c as { input: Bag }).input,
  }));
const loggingPuts = (): Status[] =>
  calls()
    .filter((c) => c.name === 'PutBucketLoggingCommand')
    .map((c) => JSON.parse(JSON.stringify(c.input['BucketLoggingStatus'])) as Status);
const writes = (): string[] =>
  calls()
    .map((c) => c.name)
    .filter((n) => /^(Put|Delete|Create)/.test(n));
const warned = (): string => childLogger.warn.mock.calls.map(([m]) => String(m)).join('\n');

const create = (block: Bag | undefined, context?: Bag): Promise<unknown> =>
  new S3BucketProvider().create('B', TYPE, props(block), context);
const update = (block: Bag | undefined, context?: Bag): Promise<unknown> =>
  new S3BucketProvider().update('B', BUCKET, TYPE, props(block), props(PREVIOUS), context);

const label = (block: Bag | undefined): string =>
  block === undefined ? 'absent' : JSON.stringify(block);

it('covers the whole input space', () => {
  // A literal, so an emptied generator cannot pass with no cases.
  expect(BLOCKS).toHaveLength(19);
  expect(BLOCKS.filter((b) => b !== undefined && !('DestinationBucketName' in b))).toHaveLength(6);
});

describe.each(BLOCKS.map((block) => [label(block), block] as const))('%s', (_label, block) => {
  const expected = cfnRequest(block);

  it('a template create sends what CloudFormation does', async () => {
    if (expected === undefined) {
      await expect(create(block)).rejects.toThrow('DestinationBucketName is an empty string');
      expect(writes()).toEqual([]);
      return;
    }
    await create(block);
    // A new bucket has no logging, so an absent block needs no call.
    expect(loggingPuts()).toEqual(block === undefined ? [] : [expected]);
  });

  it('a template update sends what CloudFormation does', async () => {
    if (expected === undefined) {
      await expect(update(block)).rejects.toThrow('DestinationBucketName is an empty string');
      expect(writes()).toEqual([]);
      return;
    }
    await update(block);
    expect(loggingPuts()).toEqual([expected]);
  });

  it.each([
    ['a replayed create', () => create(block, { replayingState: true }), 'create'],
    ['a replayed update', () => update(block, { replayingState: true }), 'update'],
  ] as const)('%s sends the same, and a blank destination what a pre-fix binary sent', async (_l, run, mode) => {
    await run();
    if (expected === undefined) {
      // A pre-fix binary cleared on update and sent nothing on create.
      expect(loggingPuts()).toEqual(mode === 'update' ? [{}] : []);
      expect(warned()).toContain('DestinationBucketName is an empty string');
      return;
    }
    expect(loggingPuts()).toEqual(mode === 'create' && block === undefined ? [] : [expected]);
  });

  it('drift --revert reads a member-less block as logging off, anything else as the template', async () => {
    await update(block, { desiredFromAwsReadback: true });
    const memberless = block !== undefined && Object.keys(block).length === 0;
    if (expected === undefined) {
      expect(loggingPuts()).toEqual([{}]);
      return;
    }
    expect(loggingPuts()).toEqual([memberless ? {} : expected]);
  });
});

describe('the readback of what was sent compares equal to the template', () => {
  /** What S3 holds after `status`, as `GetBucketLogging` returns it. */
  const readBack = async (status: Status): Promise<Bag> => {
    mockSend.mockImplementation(() => Promise.resolve(status));
    return readLogging.call(new S3BucketProvider(), BUCKET);
  };

  const selfBlocks = BLOCKS.filter(
    (b): b is Bag => b !== undefined && !('DestinationBucketName' in b)
  );

  describe.each(selfBlocks.map((b) => [label(b), b] as const))('%s', (_label, block) => {
    it('reads back the bucket itself', async () => {
      const live = await readBack(cfnRequest(block)!);
      expect(live['DestinationBucketName']).toBe(BUCKET);
    });

    it.each([
      ['a template baseline (no observed record)', (): Bag => structuredClone(block)],
      // Captured by a binary that turned the block into "logging off", or
      // written by `drift --accept` of logging turned off out of band. The
      // two are the same bag, and both stay drifted while the template
      // declares logging, as CloudFormation's template-vs-live drift does.
      ['an observed baseline of logging off (pre-fix capture or --accept)', (): Bag => ({})],
    ])('%s: no drift once live logs to itself, drift while it is off', async (_l, recorded) => {
      const provider = new S3BucketProvider();
      const live = await readBack(cfnRequest(block)!);
      const compare = async (aws: Bag): Promise<number> => {
        const pair = await provider.canonicalizeDriftPair(
          TYPE,
          { BucketName: BUCKET, LoggingConfiguration: recorded() },
          aws,
          props(block)
        );
        return calculateResourceDrift(pair.baseline, pair.aws, { unionWalkObjects: true })
          .length;
      };
      expect(await compare({ BucketName: BUCKET, LoggingConfiguration: live })).toBe(0);
      expect(await compare({ BucketName: BUCKET, LoggingConfiguration: {} })).toBeGreaterThan(0);
    });

    it('drift --revert of the completed baseline turns logging back on to itself', async () => {
      const provider = new S3BucketProvider();
      const pair = await provider.canonicalizeDriftPair(
        TYPE,
        { BucketName: BUCKET, LoggingConfiguration: {} },
        { BucketName: BUCKET, LoggingConfiguration: {} },
        props(block)
      );
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        Promise.resolve(
          cmd.constructor.name === 'GetBucketLocationCommand'
            ? { LocationConstraint: 'eu-west-1' }
            : {}
        )
      );
      await provider.update(
        'B',
        BUCKET,
        TYPE,
        pair.baseline,
        { BucketName: BUCKET, LoggingConfiguration: {} },
        { desiredFromAwsReadback: true }
      );
      expect(loggingPuts()).toEqual([cfnRequest(block)]);
    });
  });

  it.each([
    ['no LoggingConfiguration declared', undefined, {}],
    ['a named destination declared', { DestinationBucketName: 'logs' }, {}],
    [
      'a current observed baseline',
      {},
      { DestinationBucketName: BUCKET, LogFilePrefix: '' },
    ],
  ])('leaves both bags alone with %s', async (_l, declared, recorded) => {
    const baseline = { BucketName: BUCKET, LoggingConfiguration: recorded };
    const aws = { BucketName: BUCKET, LoggingConfiguration: {} };
    const pair = await new S3BucketProvider().canonicalizeDriftPair(
      TYPE,
      baseline,
      aws,
      props(declared)
    );
    expect(pair.baseline).toBe(baseline);
    expect(pair.aws).toBe(aws);
  });
});
