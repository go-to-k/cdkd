import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeDeliveryStreamCommand, UpdateDestinationCommand } from '@aws-sdk/client-firehose';

/**
 * go-to-k/cdkd#8845: `UpdateDestination` keeps a member the request omits, so
 * a revert has to send the value that clears a member set outside cdkd. The
 * cases are generated from the CloudFormation schema: every place of every
 * destination that holds a member of an S3 block or of the CloudWatch logging
 * block, driven through `update()` against a stream that merges.
 */
const mockSend = vi.fn();

vi.mock('@aws-sdk/client-firehose', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-firehose')>(
    '@aws-sdk/client-firehose'
  );
  return {
    ...actual,
    FirehoseClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
type Bag = Record<string, unknown>;

const SCHEMA = JSON.parse(
  readFileSync('tests/fixtures/cfn-schemas/AWS-KinesisFirehose-DeliveryStream.json', 'utf8')
) as { nestedPropertyPaths: Record<string, string[]> };

/** Member -> the value set outside cdkd. */
const S3_MEMBERS: Record<string, string> = {
  Prefix: 'oob/',
  ErrorOutputPrefix: 'oob-err/',
  FileExtension: '.oob',
  CustomTimeZone: 'Asia/Tokyo',
};
const LOGGING_MEMBERS: Record<string, string> = { LogGroupName: '/oob', LogStreamName: 'oob' };

/** Members of an S3 block AWS reports whether or not they were ever set, so a baseline names them. */
const ALWAYS_READ = new Set([
  'BucketARN',
  'RoleARN',
  'BufferingHints',
  'CompressionFormat',
  'EncryptionConfiguration',
  'S3BackupMode',
]);
/** Blocks an ExtendedS3 baseline spells `{}` when unset; go-to-k/cdkd#7019 owns their revert. */
const PLACEHOLDER_BLOCKS = new Set([
  'ProcessingConfiguration',
  'DataFormatConversionConfiguration',
  'DynamicPartitioningConfiguration',
  'S3BackupConfiguration',
]);

const DESTINATIONS = Object.keys(SCHEMA.nestedPropertyPaths).filter((key) =>
  key.endsWith('DestinationConfiguration')
);

/** The S3 blocks of a destination, as path prefixes (`''` for the destination itself). */
function s3Blocks(destination: string): string[] {
  return SCHEMA.nestedPropertyPaths[destination]!.filter(
    (path) => path === 'BucketARN' || path.endsWith('.BucketARN')
  ).map((path) => path.slice(0, -'BucketARN'.length));
}

const CASES = DESTINATIONS.flatMap((destination) => {
  const blocks = s3Blocks(destination);
  return SCHEMA.nestedPropertyPaths[destination]!.flatMap((path) => {
    const at = path.lastIndexOf('.') + 1;
    const [parent, member] = [path.slice(0, at), path.slice(at)];
    const value = blocks.includes(parent)
      ? S3_MEMBERS[member]
      : parent.endsWith('CloudWatchLoggingOptions.')
        ? LOGGING_MEMBERS[member]
        : undefined;
    return value === undefined ? [] : [{ destination, path, value }];
  });
});

const S3_BLOCK = {
  BucketARN: 'arn:aws:s3:::b',
  RoleARN: 'arn:aws:iam::111:role/r',
  BufferingHints: { IntervalInSeconds: 300, SizeInMBs: 5 },
  CompressionFormat: 'UNCOMPRESSED',
  EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
  CloudWatchLoggingOptions: { Enabled: false },
};

/** What a stream that never set an optional member reads back as. */
function baseline(destination: string): Bag {
  const bag: Bag = { RoleARN: S3_BLOCK.RoleARN, CloudWatchLoggingOptions: { Enabled: false } };
  for (const prefix of s3Blocks(destination)) {
    if (prefix === '') Object.assign(bag, structuredClone(S3_BLOCK));
    else bag[prefix.slice(0, -1)] = structuredClone(S3_BLOCK);
  }
  return bag;
}

function setAt(bag: Bag, path: string, value: unknown): Bag {
  const out = structuredClone(bag);
  const segments = path.split('.');
  const last = segments.pop()!;
  let node = out;
  for (const segment of segments) node = (node[segment] ??= {}) as Bag;
  node[last] = value;
  return out;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const CFN_NAME: Record<string, string> = {
  S3Update: 'S3Configuration',
  S3BackupUpdate: 'S3BackupConfiguration',
};

/** The service's merge, as measured: an omitted member keeps its value. */
function merge(live: Bag, update: Bag): Bag {
  const out = { ...live };
  for (const [key, value] of Object.entries(update)) {
    if (value === undefined) continue;
    if (key === 'CustomTimeZone' && value === '') throw new Error('refused by AWS');
    const name = CFN_NAME[key] ?? key;
    const held = out[name];
    out[name] = isBag(value) && isBag(held) ? merge(held, value) : value;
    // Measured: a processing block switched off keeps no processor.
    if (name === 'ProcessingConfiguration' && isBag(value) && value['Enabled'] === false) {
      out[name] = { Enabled: false, Processors: [] };
    }
  }
  return out;
}

async function sentUpdate(
  destination: string,
  desired: Bag,
  live: Bag,
  context: {
    desiredFromAwsReadback?: boolean;
    replayingState?: boolean;
    revertTemplateProperties?: Bag;
  }
): Promise<Bag> {
  await new FirehoseProvider().update(
    'Fh',
    'my-stream',
    TYPE,
    { [destination]: desired },
    { [destination]: live },
    context
  );
  const inputs = mockSend.mock.calls
    .map((call) => call[0] as { input: Bag })
    .filter((command) => command instanceof UpdateDestinationCommand)
    .map((command) => command.input);
  expect(inputs).toHaveLength(1);
  const key = Object.keys(inputs[0]!).find((name) => name.endsWith('DestinationUpdate'))!;
  return inputs[0]![key] as Bag;
}

/** The paths `cdkd drift` reports, through the command's own comparison. */
async function driftPaths(
  destination: string,
  live: Bag,
  record: { observed?: Bag; template?: Bag; rawObserved?: Bag }
): Promise<string[]> {
  const observed = record.rawObserved ?? (record.observed && { [destination]: record.observed });
  const properties = { [destination]: record.template ?? {} };
  const changes = await computeDriftChanges({
    resource: {
      resourceType: TYPE,
      physicalId: 'my-stream',
      properties,
      ...(observed && { observedProperties: observed }),
    },
    logicalId: 'Fh',
    provider: new FirehoseProvider(),
    comparisonBaseline: observed ?? properties,
    aws: { [destination]: live },
    readContext: {},
  } as unknown as Parameters<typeof computeDriftChanges>[0]);
  return changes.map((change) => change.path);
}

const unapplied = (destination: string, sent: Bag, live: Bag): string[] =>
  sentDiffPaths(
    { [destination]: sent },
    { [destination]: live },
    [destination],
    new FirehoseProvider(),
    TYPE,
    {}
  );

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockImplementation((command: unknown) =>
    Promise.resolve(
      command instanceof DescribeDeliveryStreamCommand
        ? {
            DeliveryStreamDescription: {
              DeliveryStreamStatus: 'ACTIVE',
              VersionId: '1',
              Destinations: [{ DestinationId: 'd-1' }],
            },
          }
        : {}
    )
  );
});

describe('drift --revert clears a Firehose member set outside cdkd (#8845)', () => {
  it('generates a case for every destination, and for each of its S3 blocks', () => {
    expect(new Set(CASES.map((c) => c.destination))).toEqual(new Set(DESTINATIONS));
    expect(DESTINATIONS.length).toBeGreaterThanOrEqual(9);
    for (const destination of DESTINATIONS) {
      expect(s3Blocks(destination).length).toBeGreaterThan(0);
    }
    const members = (paths: string[]): Set<string> => new Set(paths.map((p) => p.split('.').pop()!));
    expect(members(CASES.map((c) => c.path))).toEqual(
      new Set([...Object.keys(S3_MEMBERS), ...Object.keys(LOGGING_MEMBERS)])
    );
    const logging = DESTINATIONS.flatMap((destination) =>
      SCHEMA.nestedPropertyPaths[destination]!.filter((p) => /CloudWatchLoggingOptions\./.test(p))
    );
    expect(members(logging)).toEqual(new Set(['Enabled', ...Object.keys(LOGGING_MEMBERS)]));
  });

  it('knows every member of every S3 block: cleared, always read back, or a placeholder block', () => {
    const unknown = DESTINATIONS.flatMap((destination) =>
      s3Blocks(destination)
        // The destination itself holds S3 members only on the two S3 types.
        .filter((prefix) => prefix !== '' || /^(Extended)?S3Dest/.test(destination))
        .flatMap((prefix) =>
          SCHEMA.nestedPropertyPaths[destination]!.filter((path) => path.startsWith(prefix))
            .map((path) => path.slice(prefix.length))
            .filter((member) => member !== '' && !member.includes('.'))
            .filter(
              (member) =>
                !Object.hasOwn(S3_MEMBERS, member) &&
                member !== 'CloudWatchLoggingOptions' &&
                !ALWAYS_READ.has(member) &&
                !PLACEHOLDER_BLOCKS.has(member)
            )
            .map((member) => `${destination}.${prefix}${member}`)
        )
    );
    expect(unknown).toEqual([]);
  });

  it.each(CASES)('$destination $path', async ({ destination, path, value }) => {
    const desired = baseline(destination);
    const live = setAt(desired, path, value);
    const sent = await sentUpdate(destination, desired, live, { desiredFromAwsReadback: true });
    const after = merge(live, sent);
    expect(await driftPaths(destination, live, { observed: desired })).toEqual([
      `${destination}.${path}`,
    ]);
    expect(await driftPaths(destination, after, { observed: desired })).toEqual([]);
    expect(unapplied(destination, desired, after)).toEqual([]);
    expect(unapplied(destination, desired, live)).toEqual([`${destination}.${path}`]);
  });

  it.each(CASES)('a declared $destination $path is restored, not cleared', async (row) => {
    const desired = setAt(baseline(row.destination), row.path, 'declared');
    const live = setAt(desired, row.path, row.value);
    const sent = await sentUpdate(row.destination, desired, live, { desiredFromAwsReadback: true });
    expect(merge(live, sent)).toEqual(desired);
  });

  it.each([{}, { replayingState: true }])(
    'a deploy or a rollback keeps a removed member, as CloudFormation does (%o)',
    async (context) => {
      const destination = 'ExtendedS3DestinationConfiguration';
      const desired = baseline(destination);
      let live = desired;
      for (const [member, value] of Object.entries(S3_MEMBERS)) live = setAt(live, member, value);
      const sent = await sentUpdate(destination, desired, live, context);
      for (const member of Object.keys(S3_MEMBERS)) expect(sent).not.toHaveProperty(member);
      expect(sent['CloudWatchLoggingOptions']).toEqual({ Enabled: false });
    }
  );

  it('turns off logging and processing a non-S3 destination gained outside cdkd', async () => {
    const destination = 'SplunkDestinationConfiguration';
    const desired = baseline(destination);
    delete desired['CloudWatchLoggingOptions'];
    const live = {
      ...desired,
      CloudWatchLoggingOptions: { Enabled: true, LogGroupName: '/oob', LogStreamName: 's' },
      ProcessingConfiguration: { Enabled: true, Processors: [{ Type: 'Lambda' }] },
    };
    const sent = await sentUpdate(destination, desired, live, { desiredFromAwsReadback: true });
    expect(sent['CloudWatchLoggingOptions']).toEqual({
      Enabled: false,
      LogGroupName: '',
      LogStreamName: '',
    });
    expect(sent['ProcessingConfiguration']).toEqual({ Enabled: false });
    const after = merge(live, sent);
    expect(await driftPaths(destination, after, { observed: desired })).toEqual([]);
    expect(unapplied(destination, desired, after)).toEqual([]);
  });

  it.each(CASES)(
    'a $destination $path the template declares and the baseline lacks is not cleared',
    async ({ destination, path, value }) => {
      const desired = baseline(destination);
      const live = setAt(desired, path, value);
      const sent = await sentUpdate(destination, desired, live, {
        desiredFromAwsReadback: true,
        revertTemplateProperties: { [destination]: live },
      });
      expect(merge(live, sent)).toEqual(live);
    }
  );

  it('does not turn off logging or processing the template declares and the baseline lacks', async () => {
    const destination = 'SplunkDestinationConfiguration';
    const desired = baseline(destination);
    delete desired['CloudWatchLoggingOptions'];
    const live = {
      ...desired,
      CloudWatchLoggingOptions: { Enabled: true, ...LOGGING_MEMBERS },
      ProcessingConfiguration: { Enabled: true, Processors: [{ Type: 'Lambda' }] },
    };
    const sent = await sentUpdate(destination, desired, live, {
      desiredFromAwsReadback: true,
      revertTemplateProperties: { [destination]: live },
    });
    expect(merge(live, sent)).toEqual(live);
  });

  it('sends no processing block for one already off, nor its own spelling on ExtendedS3', async () => {
    const off = { ProcessingConfiguration: { Enabled: false, Processors: [] } };
    const on = { ProcessingConfiguration: { Enabled: true, Processors: [{ Type: 'Lambda' }] } };
    for (const [destination, processing] of [
      ['SplunkDestinationConfiguration', off],
      ['ExtendedS3DestinationConfiguration', on],
    ] as const) {
      mockSend.mockClear();
      const desired = baseline(destination);
      const live = { ...desired, ...processing };
      const sent = await sentUpdate(destination, desired, live, { desiredFromAwsReadback: true });
      expect(sent['ProcessingConfiguration']).toBeUndefined();
    }
  });

  it('writes nothing into an S3 backup the baseline records as empty (#7019)', async () => {
    const destination = 'ExtendedS3DestinationConfiguration';
    const desired = { ...baseline(destination), S3BackupConfiguration: {} };
    const live = {
      ...baseline(destination),
      S3BackupConfiguration: { ...structuredClone(S3_BLOCK), Prefix: 'oob/' },
    };
    const sent = await sentUpdate(destination, desired, live, { desiredFromAwsReadback: true });
    expect(sent['S3BackupUpdate']).toBeUndefined();
  });

  it('never clears a member the template declares and an older baseline lacks', async () => {
    const destination = 'ExtendedS3DestinationConfiguration';
    const desired = baseline(destination);
    let live = desired;
    for (const [member, value] of Object.entries(S3_MEMBERS)) live = setAt(live, member, value);
    live = setAt(live, 'CloudWatchLoggingOptions', { Enabled: true, ...LOGGING_MEMBERS });
    for (const key of [destination, 'S3DestinationConfiguration']) {
      mockSend.mockClear();
      const sent = await sentUpdate(destination, desired, live, {
        desiredFromAwsReadback: true,
        revertTemplateProperties: { [key]: live },
      });
      for (const member of Object.keys(S3_MEMBERS)) expect(sent).not.toHaveProperty(member);
      expect(sent['CloudWatchLoggingOptions']).toEqual({ Enabled: false });
    }
  });
});

describe('a declared unset value stays compared (#8845)', () => {
  // The value that means "unset", declared in the template.
  const declaredValue = (path: string): string => (path.endsWith('CustomTimeZone') ? 'UTC' : '');

  it.each(CASES)('$destination $path', async ({ destination, path, value }) => {
    const template = setAt(baseline(destination), path, declaredValue(path));
    const live = setAt(template, path, value);
    // No observed baseline: only the template's own members are walked.
    expect(await driftPaths(destination, live, { template })).toEqual([`${destination}.${path}`]);
    expect(await driftPaths(destination, live, { template, observed: template })).toEqual([
      `${destination}.${path}`,
    ]);
    expect(await driftPaths(destination, template, { template })).toEqual([]);
    expect(await driftPaths(destination, baseline(destination), { template })).toEqual([]);
  });

  it.each(DESTINATIONS)('%s: processing declared off and turned on in AWS', async (destination) => {
    const template = { ...baseline(destination), ProcessingConfiguration: { Enabled: false } };
    const live = {
      ...template,
      ProcessingConfiguration: { Enabled: true, Processors: [{ Type: 'Lambda' }] },
    };
    expect(await driftPaths(destination, live, { template })).toEqual([
      `${destination}.ProcessingConfiguration.Enabled`,
    ]);
    const off = { ...template, ProcessingConfiguration: { Enabled: false, Processors: [] } };
    expect(await driftPaths(destination, off, { template })).toEqual([]);
    expect(await driftPaths(destination, off, { observed: baseline(destination) })).toEqual([]);
  });

  it('reads a disabled block rebuilt without a prototype as unset', async () => {
    const destination = 'ExtendedS3DestinationConfiguration';
    const bare = (bag: Bag): Bag => Object.assign(Object.create(null) as Bag, bag);
    const template = {
      ...baseline(destination),
      DynamicPartitioningConfiguration: bare({
        Enabled: false,
        RetryOptions: bare({ DurationInSeconds: 300 }),
      }),
    };
    const live = { ...baseline(destination), DynamicPartitioningConfiguration: {} };
    expect(await driftPaths(destination, live, { observed: template })).toEqual([]);
  });

  it('reads a baseline from before go-to-k/cdkd#7734 without phantom drift', async () => {
    const destination = 'SplunkDestinationConfiguration';
    const live = setAt(baseline(destination), 'S3Configuration.Prefix', '');
    const { S3Configuration, ...rest } = baseline(destination);
    for (const s3 of [S3Configuration, { ...(S3Configuration as Bag), Prefix: '' }]) {
      const rawObserved = { [destination]: { ...rest, S3DestinationDescription: s3 } };
      expect(await driftPaths(destination, live, { rawObserved })).toEqual([]);
    }
  });
});
