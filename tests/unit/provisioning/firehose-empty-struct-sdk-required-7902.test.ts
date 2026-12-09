import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * No `AWS::KinesisFirehose::DeliveryStream` struct declared EMPTY (`{}`)
 * reaches Firehose without a member the API requires (go-to-k/cdkd#7902).
 *
 * The CloudFormation schema leaves `SchemaEvolutionConfiguration.Enabled`
 * optional, but Firehose refuses the struct without it; CloudFormation
 * accepts the `{}` and the live value stays (measured, #7683 batch 8). The
 * class is every struct whose SDK shape requires a member the schema does not.
 *
 * The population is derived, not listed: every object struct in the schema
 * fixture whose definition has no `required` member (one with a required
 * member is refused before any call by `nested-required.ts`). Each is driven
 * through `create()` and a template-path `update()` with a bag GENERATED from
 * the schema (every enclosing struct filled with its required members), and
 * each request sent is walked against the SDK's own input schema
 * (`CreateDeliveryStreamInput$`, `UpdateDestinationInput$`), whose structs
 * carry their required-member count. A struct sent without a required member
 * fails the test unless it is listed below with its reason.
 */

beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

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

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  CreateDeliveryStreamCommand,
  CreateDeliveryStreamInput$,
  DescribeDeliveryStreamCommand,
  UpdateDestinationCommand,
  UpdateDestinationInput$,
} from '@aws-sdk/client-firehose';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { OMITTED_WHEN_EMPTY } from '../../../src/provisioning/providers/firehose/empty-structs.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const STREAM = 'my-stream';

type Bag = Record<string, unknown>;

const schema = JSON.parse(
  readFileSync(
    new URL('../../fixtures/cfn-schemas/AWS-KinesisFirehose-DeliveryStream.json', import.meta.url),
    'utf8'
  )
) as {
  propertyTypes: Record<string, string>;
  nestedRequired: Record<string, string[]>;
};

/**
 * Structs that still reach the wire without an SDK-required member, each
 * with the reason that is right. A NEW entry needs a CloudFormation
 * measurement first: CloudFormation may refuse the `{}`, keep the live value,
 * or apply a default.
 */
const KNOWN_UNHANDLED = new Map<string, string>([
  [
    'create:DirectPutSourceConfiguration',
    'CloudFormation parity: CloudFormation refuses this create too ("Value at ' +
      "'directPutSourceConfiguration.throughputHintInMBs' failed to satisfy constraint: " +
      'Member must not be null", measured, #7902)',
  ],
]);

const requiredOf = (path: string): string[] => schema.nestedRequired[path.replaceAll('[]', '')] ?? [];

/** A struct at `path` holding each schema-required member, recursively. */
const fill = (path: string): Bag => {
  const struct: Bag = {};
  for (const member of requiredOf(path)) {
    const at = `${path}.${member}`;
    switch (schema.propertyTypes[at]) {
      case 'object':
        struct[member] = fill(at);
        break;
      case 'array':
        struct[member] =
          schema.propertyTypes[`${at}[]`] === 'object' ? [fill(`${at}[]`)] : ['x'];
        break;
      case 'boolean':
        struct[member] = true;
        break;
      case 'integer':
      case 'number':
        struct[member] = 1;
        break;
      default:
        struct[member] = 'x';
    }
  }
  return struct;
};

const DESTINATION_SUFFIX = 'DestinationConfiguration';

/** A stream bag declaring `{}` at `path`, every enclosing struct filled. */
const bagWith = (path: string): Bag => {
  const segments = path.split('.');
  const bag: Bag = {};
  if (!segments[0]!.endsWith(DESTINATION_SUFFIX)) {
    bag['ExtendedS3DestinationConfiguration'] = fill('ExtendedS3DestinationConfiguration');
  }
  let node: Bag = bag;
  for (const [i, segment] of segments.entries()) {
    const key = segment.replace('[]', '');
    const here = segments.slice(0, i + 1).join('.');
    const last = i === segments.length - 1;
    const struct: Bag = last ? {} : { ...fill(here), ...((node[key] as Bag | undefined) ?? {}) };
    const existing = node[key];
    if (segment.endsWith('[]')) {
      node[key] = [struct];
    } else if (!last && existing && typeof existing === 'object' && !Array.isArray(existing)) {
      Object.assign(existing as Bag, struct);
      node = existing as Bag;
      continue;
    } else {
      node[key] = struct;
    }
    node = struct;
  }
  return bag;
};

/**
 * A schema node: a lazy reference, a lazy reference wrapped with member
 * traits (`[() => X$, traits]`), a primitive id, or an encoded shape.
 */
type SchemaRef = unknown;
const resolve = (ref: SchemaRef): unknown => {
  if (typeof ref === 'function') return ref();
  if (Array.isArray(ref) && typeof ref[0] === 'function') return resolve(ref[0]);
  return ref;
};

/** Every struct path the walker entered, so a skipped subtree shows. */
const walked = new Set<string>();

/**
 * Every struct member the SDK schema marks required (the first N names of a
 * `[3, ns, name, traits, names, members, N]` struct) that `value` leaves unset.
 */
const missingRequired = (value: unknown, ref: SchemaRef, path: string, out: string[]): void => {
  const shape = resolve(ref);
  if (!Array.isArray(shape) || value == null || typeof value !== 'object') return;
  switch (shape[0]) {
    case 3: {
      walked.add(path);
      const names = shape[4] as string[];
      const members = shape[5] as SchemaRef[];
      const required = (shape[6] as number | undefined) ?? 0;
      const struct = value as Bag;
      for (const name of names.slice(0, required)) {
        if (struct[name] == null) out.push(`${path}.${name}`);
      }
      names.forEach((name, i) => missingRequired(struct[name], members[i], `${path}.${name}`, out));
      return;
    }
    case 1:
      if (Array.isArray(value)) {
        value.forEach((v, i) => missingRequired(v, shape[4], `${path}[${i}]`, out));
      }
      return;
    case 2:
      for (const [k, v] of Object.entries(value as Bag)) {
        missingRequired(v, shape[5], `${path}.${k}`, out);
      }
      return;
    default:
      return;
  }
};

const descriptionKey = (destination: string): string =>
  destination.replace(/Configuration$/, 'Description');

const respond = (destination: string): void => {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof CreateDeliveryStreamCommand) {
      return Promise.resolve({
        DeliveryStreamARN: `arn:aws:firehose:us-east-1:123456789012:deliverystream/${STREAM}`,
      });
    }
    if (command instanceof DescribeDeliveryStreamCommand) {
      return Promise.resolve({
        DeliveryStreamDescription: {
          DeliveryStreamName: STREAM,
          DeliveryStreamARN: `arn:aws:firehose:us-east-1:123456789012:deliverystream/${STREAM}`,
          DeliveryStreamStatus: 'ACTIVE',
          VersionId: '1',
          Destinations: [
            { DestinationId: 'destinationId-000000000001', [descriptionKey(destination)]: {} },
          ],
        },
      });
    }
    return Promise.resolve({});
  });
};

const destinationOf = (bag: Bag): string =>
  Object.keys(bag).find((k) => k.endsWith(DESTINATION_SUFFIX))!;

/** The SDK-required members each request built from `bag` leaves unset. */
async function drive(
  entry: 'create' | 'update',
  path: string
): Promise<{ sent: boolean; missing: string[] }> {
  const bag = bagWith(path);
  const destination = destinationOf(bag);
  respond(destination);
  mockSend.mockClear();
  const provider = new FirehoseProvider();
  try {
    if (entry === 'create') {
      await provider.create('Fh', TYPE, { DeliveryStreamName: STREAM, ...bag });
    } else {
      const previous = structuredClone(bag);
      // The previous side lacks the struct, so the destination differs.
      const segments = path.split('.');
      let node: unknown = previous;
      for (const segment of segments.slice(0, -1)) {
        node = (node as Bag)[segment.replace('[]', '')];
        if (segment.endsWith('[]')) node = (node as unknown[])[0];
      }
      delete (node as Bag)[segments.at(-1)!.replace('[]', '')];
      await provider.update('Fh', STREAM, TYPE, bag, previous);
    }
  } catch {
    // A refusal before the call sends nothing; one after it is walked below.
  }
  const missing: string[] = [];
  let sent = false;
  for (const [command] of mockSend.mock.calls) {
    if (command instanceof CreateDeliveryStreamCommand) {
      sent = true;
      missingRequired(command.input, CreateDeliveryStreamInput$, 'Create', missing);
    }
    if (command instanceof UpdateDestinationCommand) {
      sent = true;
      missingRequired(command.input, UpdateDestinationInput$, 'Update', missing);
    }
  }
  return { sent, missing };
}

/**
 * Top-level properties that keep the stream on Cloud Control, whose handler
 * is CloudFormation's own: no request of cdkd's carries them.
 */
const CLOUD_CONTROL_ROOTS = new Set(
  new FirehoseProvider().unhandledByDesign.get(TYPE)?.keys() ?? []
);

const POPULATION = Object.entries(schema.propertyTypes)
  .filter(([path, type]) => type === 'object' && requiredOf(path).length === 0)
  .map(([path]) => path)
  .filter((path) => !CLOUD_CONTROL_ROOTS.has(path.split('.')[0]!));
// No list-element struct joins it: each has a required member in the fixture.

describe('Firehose empty structs never reach the API without a required member (#7902)', () => {
  it('derives the population from the schema fixture', () => {
    // A floor, so a fixture or filter change cannot empty the population.
    expect(POPULATION.length).toBeGreaterThanOrEqual(80);
    for (const path of OMITTED_WHEN_EMPTY.keys()) expect(POPULATION).toContain(path);
  });

  it('sends every struct with the members its SDK shape requires', async () => {
    const unhandled: string[] = [];
    let createsSent = 0;
    let updatesSent = 0;
    for (const path of POPULATION) {
      for (const entry of ['create', 'update'] as const) {
        const { sent, missing } = await drive(entry, path);
        if (sent && entry === 'create') createsSent++;
        if (sent && entry === 'update') updatesSent++;
        if (missing.length > 0) unhandled.push(`${entry}:${path} -> ${missing.join(', ')}`);
      }
    }
    // The bags reach the wire: a refusal-before-call everywhere proves nothing.
    expect(createsSent).toBeGreaterThanOrEqual(POPULATION.length - 5);
    expect(updatesSent).toBeGreaterThanOrEqual(60);
    // ...and the walker enters every destination's request struct.
    const destinations = Object.keys(schema.propertyTypes).filter(
      (path) =>
        !path.includes('.') && path.endsWith(DESTINATION_SUFFIX) && !CLOUD_CONTROL_ROOTS.has(path)
    );
    expect(destinations.length).toBeGreaterThanOrEqual(9);
    expect(CLOUD_CONTROL_ROOTS).toContain('SnowflakeDestinationConfiguration');
    for (const destination of destinations) {
      expect(walked).toContain(`Create.${destination}`);
    }
    const updateStructs = [...walked].filter((path) => /^Update\.[A-Za-z0-9]+$/.test(path));
    expect(updateStructs.length).toBeGreaterThanOrEqual(9);
    const unexpected = unhandled.filter((row) => !KNOWN_UNHANDLED.has(row.split(' -> ')[0]!));
    expect(unexpected).toEqual([]);
    // A listed exemption that no longer fires is stale.
    for (const key of KNOWN_UNHANDLED.keys()) {
      expect(unhandled.some((row) => row.startsWith(`${key} -> `))).toBe(true);
    }
  });
});

describe('Iceberg SchemaEvolution / TableCreation declared {} (#7902)', () => {
  const ICEBERG: Bag = {
    RoleARN: 'arn:aws:iam::123456789012:role/fh',
    CatalogConfiguration: { CatalogArn: 'arn:aws:glue:us-east-1:123456789012:catalog' },
    S3Configuration: {
      BucketARN: 'arn:aws:s3:::b',
      RoleARN: 'arn:aws:iam::123456789012:role/fh',
    },
  };
  const withStructs = (value: unknown): Bag => ({
    IcebergDestinationConfiguration: {
      ...ICEBERG,
      SchemaEvolutionConfiguration: value,
      TableCreationConfiguration: value,
    },
  });
  const updateInput = (): Record<string, unknown> => {
    const call = mockSend.mock.calls.find(([c]) => c instanceof UpdateDestinationCommand);
    return (call![0] as UpdateDestinationCommand).input.IcebergDestinationUpdate as Record<
      string,
      unknown
    >;
  };

  beforeEach(() => respond('IcebergDestinationConfiguration'));

  it.each([
    ['{}', {}],
    ['a null member', { Enabled: null }],
  ])('update leaves a struct declaring %s out, keeping the live value', async (_, value) => {
    await new FirehoseProvider().update(
      'Fh',
      STREAM,
      TYPE,
      withStructs(value),
      withStructs({ Enabled: false })
    );
    const sent = updateInput();
    expect(sent).not.toHaveProperty('SchemaEvolutionConfiguration');
    expect(sent).not.toHaveProperty('TableCreationConfiguration');
    expect(sent['RoleARN']).toBe(ICEBERG['RoleARN']);
  });

  it('update still sends a declared member', async () => {
    await new FirehoseProvider().update(
      'Fh',
      STREAM,
      TYPE,
      withStructs({ Enabled: false }),
      withStructs({})
    );
    const sent = updateInput();
    expect(sent['SchemaEvolutionConfiguration']).toEqual({ Enabled: false });
    expect(sent['TableCreationConfiguration']).toEqual({ Enabled: false });
  });

  // Defensive: the readback never emits `{}` here (`pickDefinedDeep` drops an
  // empty struct), but a `desiredFromAwsReadback` bag holding one is omitted.
  it('a desiredFromAwsReadback bag holding {} leaves it out too (defensive)', async () => {
    await new FirehoseProvider().update(
      'Fh',
      STREAM,
      TYPE,
      withStructs({}),
      withStructs({ Enabled: false }),
      { desiredFromAwsReadback: true }
    );
    expect(updateInput()).not.toHaveProperty('SchemaEvolutionConfiguration');
  });

  it('create leaves a {} out and sends a declared member', async () => {
    await new FirehoseProvider().create('Fh', TYPE, {
      DeliveryStreamName: STREAM,
      ...withStructs({}),
    });
    const created = mockSend.mock.calls.find(([c]) => c instanceof CreateDeliveryStreamCommand)![0]
      .input.IcebergDestinationConfiguration as Record<string, unknown>;
    expect(created).not.toHaveProperty('SchemaEvolutionConfiguration');
    expect(created).not.toHaveProperty('TableCreationConfiguration');

    mockSend.mockClear();
    await new FirehoseProvider().create('Fh', TYPE, {
      DeliveryStreamName: STREAM,
      ...withStructs({ Enabled: false }),
    });
    const declared = mockSend.mock.calls.find(([c]) => c instanceof CreateDeliveryStreamCommand)![0]
      .input.IcebergDestinationConfiguration as Record<string, unknown>;
    expect(declared['SchemaEvolutionConfiguration']).toEqual({ Enabled: false });
  });
});
