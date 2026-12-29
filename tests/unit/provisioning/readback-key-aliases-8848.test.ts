import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { withPriorSecretPositions } from '../../../src/cli/commands/import/stack-state.js';
import {
  DescribeDeliveryStreamCommand,
  UpdateDestinationCommand,
} from '@aws-sdk/client-firehose';

const mockSend = vi.hoisted(() => vi.fn());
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

import {
  buildStackState,
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { revertWriteOnlyResendNames } from '../../../src/cli/commands/drift/revert-write-only.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import {
  leavesInOrderOf,
  withOffTemplateEchoesMasked,
} from '../../../src/deployment/secret-redaction/off-template-echo.js';
import { redactForState } from '../../../src/deployment/secret-redaction.js';
import { updateWithConflictResend } from '../../../src/provisioning/cloud-control/update-conflict-resend.js';
import { readCurrentState as ccRead } from '../../../src/provisioning/cloud-control/read.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const LEGACY = 'S3DestinationConfiguration';
const EXTENDED = 'ExtendedS3DestinationConfiguration';
const REFERENCE = '{{resolve:secretsmanager:prefix-secret:SecretString:::}}';
const OLD_SECRET = 'OLDSECRET-11111111';
const NEW_SECRET = 'NEWSECRET-22222222';

const block = (prefix: string): Bag => ({
  BucketARN: 'arn:aws:s3:::b',
  RoleARN: 'arn:aws:iam::111:role/r',
  Prefix: prefix,
});
const template = (prefix: string, extra: Bag = {}): Bag => ({ [LEGACY]: block(prefix), ...extra });
const record = (properties: Bag, over: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 's',
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  ...over,
});
let livePrefix: string;
const provider = (): FirehoseProvider => new FirehoseProvider();
const read = async (properties: Bag): Promise<Bag> =>
  (await provider().readCurrentState('s', 'Fh', TYPE, properties)) as Bag;
const persisted = (bag: Bag | undefined, source: Bag): Bag =>
  redactForState(bag ?? {}, { provenance: 'state-baseline', resourceType: undefined, secrets: new Map(), source });
const prefixOf = (bag: Bag | undefined): unknown => (bag?.[LEGACY] as Bag | undefined)?.['Prefix'];

beforeEach(() => {
  livePrefix = OLD_SECRET;
  mockSend.mockImplementation(async (command: unknown) =>
    command instanceof DescribeDeliveryStreamCommand
      ? {
          DeliveryStreamDescription: {
            DeliveryStreamName: 's',
            DeliveryStreamStatus: 'ACTIVE',
            VersionId: '1',
            Destinations: [
              {
                DestinationId: 'd',
                S3DestinationDescription: block(livePrefix),
                ExtendedS3DestinationDescription: { ...block(livePrefix), S3BackupMode: 'Disabled' },
              },
            ],
          },
        }
      : { Tags: [] }
  );
});

describe('the read (go-to-k/cdkd#8848)', () => {
  it('names the S3 destination as the record declares it, on both routes', async () => {
    const model = { [EXTENDED]: block('a/') };
    const cc = {
      cloudControlClient: {
        send: async () => ({ ResourceDescription: { Properties: JSON.stringify(model) } }),
      },
    };
    const readCc = (properties?: Bag) => ccRead.call(cc as never, 's', 'Fh', TYPE, properties);
    expect(await readCc(template('a/'))).toEqual({ [LEGACY]: block('a/') });
    expect(await readCc(model)).toEqual(model);
    expect(await readCc()).toEqual(model);

    const legacy = await read(template('a/'));
    expect(legacy).not.toHaveProperty(EXTENDED);
    expect(prefixOf(legacy)).toBe(OLD_SECRET);
    expect(await read({ [EXTENDED]: block('a/') })).not.toHaveProperty(LEGACY);
  });
});

describe('a record an older cdkd wrote', () => {
  const old = () => record(template('a/'), { observedProperties: { [EXTENDED]: block('a/') } });
  const backend = (body: unknown) =>
    new S3StateBackend(
      {
        config: { region: async () => 'us-east-1' },
        send: async () => ({ Body: { transformToString: async () => JSON.stringify(body) } }),
      } as never,
      { bucket: 'b', prefix: 'cdkd' }
    );

  it('is loaded with its snapshot under the declared key', () => {
    const state = { version: STATE_SCHEMA_VERSION_CURRENT, resources: { Fh: old() } };
    const loaded = backend(state).parseStateBody(JSON.stringify(state), 'S');
    expect(loaded.resources['Fh']!.observedProperties).toEqual({ [LEGACY]: block('a/') });
  });

  it('is loaded so as an orphan and as a superseded copy too', () => {
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      resources: {},
      orphans: [{ logicalId: 'Fh', state: old() }],
      supersededResources: [{ logicalId: 'Fh', state: old() }, null],
    };
    const loaded = backend(state).parseStateBody(JSON.stringify(state), 'S');
    const [orphan] = loaded.orphans!;
    const [superseded] = loaded.supersededResources!;
    for (const entry of [orphan!, superseded!]) {
      expect(entry.state.observedProperties).toEqual({ [LEGACY]: block('a/') });
    }
  });

  it('is restored from a journal with it under the declared key', async () => {
    const op = { logicalId: 'Fh', changeType: 'UPDATE', resourceType: TYPE, physicalId: 's' };
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'failure',
          initialDeploy: false,
          operations: [{ ...op, previousState: old() }],
          failedOperations: [{ ...op, error: 'x', previousState: old() }],
        },
      ],
    };
    const loaded = await backend(journal).loadRollbackJournal('S', 'us-east-1');
    const [segment] = loaded!.segments;
    for (const { previousState } of [segment!.operations[0]!, segment!.failedOperations![0]!]) {
      expect(previousState!.observedProperties).toEqual({ [LEGACY]: block('a/') });
    }
  });
});

const capture = (from = provider()): ObservedCapture =>
  new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: {
      getProviderFor: () => ({ provider: from, provisionedBy: 'sdk' }),
    } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });

describe('every writer of a snapshot, after the secret was rotated', () => {
  const snapshot = (prefix: string): Bag => ({ [LEGACY]: block(prefix) });

  async function tagsOnlyDeploy(prefix: string, prior: Bag | undefined): Promise<ResourceState> {
    const tags = { Tags: [{ Key: 'k', Value: 'v' }] };
    const before = record(template(prefix), prior && { observedProperties: prior });
    const after = record(template(prefix, tags));
    const observed = capture();
    const sent = template(prefix === REFERENCE ? NEW_SECRET : prefix, tags);
    observed.kickOffObservedCapture(
      provider(),
      'Fh',
      's',
      TYPE,
      sent,
      { afterOwnWrite: true },
      undefined,
      undefined,
      { inPlace: true } as never
    );
    await observed.drainObservedCaptures({ Fh: after }, { Fh: before });
    return after;
  }

  it.each([undefined, snapshot(REFERENCE)])('a deploy that leaves the block alone', async (prior) => {
    const after = await tagsOnlyDeploy(REFERENCE, prior);
    const saved = persisted(after.observedProperties, after.properties!);
    expect(JSON.stringify(saved)).not.toContain(OLD_SECRET);
    expect(prefixOf(saved)).toBe(REFERENCE);
  });

  it('a deploy keeps a change made outside cdkd as drift', async () => {
    livePrefix = 'oob/';
    expect(prefixOf((await tagsOnlyDeploy('a/', snapshot('a/'))).observedProperties)).toBe('a/');
  });

  it('a create whose block embeds a secret too short to find by value', async () => {
    livePrefix = 'folder/xy/';
    const embedded = `folder/${REFERENCE}/`;
    const secrets = new Map([['xy', REFERENCE]]);
    const rec = record(template(embedded));
    const observed = capture();
    const context = { afterOwnWrite: true };
    observed.kickOffObservedCapture(provider(), 'Fh', 's', TYPE, template(livePrefix), context, secrets);
    await observed.drainObservedCaptures({ Fh: rec }, {});
    const saved = redactForState(rec.observedProperties!, {
      provenance: 'state-baseline',
      resourceType: undefined,
      secrets,
      source: rec.properties!,
    });
    expect(prefixOf(saved)).toBe(embedded);
  });

  it('a deploy-start refresh of a record with none', async () => {
    const rec = record(template(REFERENCE));
    const observed = capture();
    observed.kickOffAutoRefreshObservedProperties({ Fh: rec }, {
      imports: [],
      outputReads: [],
    } as never);
    await observed.drainObservedCaptures({ Fh: rec }, { Fh: rec });
    expect(prefixOf(persisted(rec.observedProperties, rec.properties!))).toBe(REFERENCE);
  });

  it('a rollback', async () => {
    const restored = record(template(REFERENCE), { observedProperties: snapshot(REFERENCE) });
    const out = await withRefreshedObservedBaseline(structuredClone(restored), {
      provider: provider(),
      op: { logicalId: 'Fh', resourceType: TYPE, properties: template('b/') },
      desiredProps: template(NEW_SECRET),
      restored,
      stateResources: { Fh: record(template('b/')) },
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t: string) => t,
      logger: { debug: () => {}, warn: () => {} },
      inScope: (fn: () => unknown) => fn(),
      capture: true,
      publicTokens: new Set(),
    } as never);
    expect(JSON.stringify(out.observedProperties)).not.toContain(OLD_SECRET);
    expect(prefixOf(out.observedProperties)).toBe(REFERENCE);
  });
});

describe('a template that switches the spelling', () => {
  const without = (key: string): Bag => {
    const { Prefix: _removed, ...rest } = block('');
    return { [key]: rest };
  };

  it.each([
    [LEGACY, EXTENDED],
    [EXTENDED, LEGACY],
  ])('and drops a secret member AWS keeps, %s to %s', (from, to) => {
    const observed = { [to]: block(OLD_SECRET) };
    const out = withOffTemplateEchoesMasked(
      record(without(to), { observedProperties: observed }),
      { readback: observed },
      new Set(),
      [{ properties: { [from]: block(REFERENCE) } }]
    );
    expect(JSON.stringify(out)).not.toContain(OLD_SECRET);
    expect(out.observedMaskedLeaves).toEqual([[to, 'Prefix']]);
  });

  it.each(['noEchoLeaves', 'observedMaskedLeaves'])(
    'and drops a member only the earlier %s names as secret',
    (field) => {
      const observed = { [EXTENDED]: block(OLD_SECRET) };
      const properties = field === 'noEchoLeaves' ? { [LEGACY]: block('plain') } : without(LEGACY);
      const out = withOffTemplateEchoesMasked(
        record(without(EXTENDED), { observedProperties: observed }),
        { readback: observed },
        new Set(),
        [{ properties, [field]: [[LEGACY, 'Prefix']] }]
      );
      expect(JSON.stringify(out)).not.toContain(OLD_SECRET);
      expect(out.observedMaskedLeaves).toEqual([[EXTENDED, 'Prefix']]);
    }
  );

  it.each([
    [LEGACY, EXTENDED],
    [EXTENDED, LEGACY],
  ])('is rolled back with the NoEcho value AWS holds, %s from %s', async (restored, current) => {
    const baseline = record({ [restored]: block('***') }, { noEchoLeaves: [[restored, 'Prefix']] });
    const { desired } = await substituteMarkedNoEchoLeaves({
      desired: structuredClone(baseline.properties!),
      baseline,
      live: record({ [current]: block('***') }, { noEchoLeaves: [[current, 'Prefix']] }),
      logicalId: 'Fh',
      ctx: {
        region: 'us-east-1',
        providerRegistry: { getProviderFor: () => ({ provider: provider() }) },
      } as never,
      secrets: new Map(),
      routedVia: ['sdk'],
      stackName: 'S',
    });
    expect((desired![restored] as Bag)['Prefix']).toBe(OLD_SECRET);
  });
});

describe('a revert sends the block as the service updates it', () => {
  const live = { [LEGACY]: { ...block('x/'), FileExtension: '.oob', S3BackupMode: 'Disabled' } };

  it('on the SDK route, with a member only the extended shape has cleared', async () => {
    livePrefix = 'x/';
    await provider().update('Fh', 's', TYPE, template('a/'), live, {
      desiredFromAwsReadback: true,
      revertTemplateProperties: template('a/'),
    } as never);
    const sent = mockSend.mock.calls
      .map(([command]) => command as unknown)
      .filter((c): c is UpdateDestinationCommand => c instanceof UpdateDestinationCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.S3DestinationUpdate).toBeUndefined();
    expect(sent[0]!.input.ExtendedS3DestinationUpdate).toMatchObject({
      Prefix: 'a/',
      FileExtension: '',
    });
  });

  it('on the Cloud Control route, and a deploy keeps the declared key', async () => {
    const bags: Bag[][] = [];
    const self = {
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      updateOnce: async (_l: string, id: string, _t: string, desired: Bag, previous: Bag) => {
        bags.push([desired, previous]);
        return { physicalId: id, wasReplaced: false };
      },
    };
    const send = (context: unknown) =>
      updateWithConflictResend.call(self as never, 'Fh', 's', TYPE, template('a/'), live, context as never);
    await send({ desiredFromAwsReadback: true });
    await send({});
    expect(bags[0]!.map((bag) => Object.keys(bag))).toEqual([[EXTENDED], [EXTENDED]]);
    expect(bags[1]!.map((bag) => Object.keys(bag))).toEqual([[LEGACY], [LEGACY]]);
  });

  it('does not put the template back over a value the snapshot accepted', () => {
    const names = (awsProperties: Bag) =>
      revertWriteOnlyResendNames(TYPE, template('a/'), new Set([LEGACY]), {
        awsProperties,
        changes: [{ path: 'Tags', stateValue: 1, awsValue: 2 }],
      } as never);
    expect(names(live)).toEqual([]);
    expect(names({})).toEqual([LEGACY]);
  });
});

async function importCapture(
  resources: Record<string, ResourceState>,
  imported: string[],
  read?: Record<string, unknown>,
  existing?: Record<string, ResourceState>
) {
  await captureObservedForImportedResources(
    {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'S',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    {
      getProviderFor: () => ({
        provider: read ? { readCurrentState: async () => read } : provider(),
        provisionedBy: 'sdk',
      }),
    } as never,
    { debug: () => {}, info: () => {}, warn: () => {} } as never,
    new ObservedBaselineRefusals(new Set()),
    new Set(imported),
    'reconcile-with-aws',
    existing && ({ resources: existing } as never)
  );
}

it('an import records no rotated secret', async () => {
  const resources = { Fh: record(template(REFERENCE)) };
  await importCapture(resources, ['Fh']);
  expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  expect(prefixOf(resources.Fh.observedProperties)).toBe(REFERENCE);
});

it('an import of another resource keeps a kept value of a removed secret masked', async () => {
  const { Prefix: _removed, ...rest } = block('');
  const kept = record(
    { [EXTENDED]: rest },
    {
      observedProperties: { [EXTENDED]: block('***') },
      observedMaskedLeaves: [[EXTENDED, 'Prefix']],
    }
  );
  const resources = { Fh: kept };
  await importCapture(resources, []);
  expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  expect(resources.Fh.observedMaskedLeaves).toEqual([[EXTENDED, 'Prefix']]);
});

it.each([
  ['the same stream', 's', 'Fh', true],
  ['the same stream under a new logical id', 's', 'Old', true],
  ['another stream', 'other', 'Fh', false],
])('a re-import of %s keeps what its record knew to be secret', async (_n, physicalId, id, kept) => {
  const { Prefix: _removed, ...rest } = block('');
  const prior = record({ [EXTENDED]: block(REFERENCE) });
  const { resources } = buildStackState(
    'S',
    'us-east-1',
    [{ logicalId: 'Fh', resourceType: TYPE, outcome: 'imported', physicalId }],
    new TemplateParser(),
    { Resources: { Fh: { Type: TYPE, Properties: { [EXTENDED]: rest } } } },
    {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'S',
      region: 'us-east-1',
      resources: { [id]: prior },
      outputs: {},
      lastModified: 0,
    },
    false
  );
  await importCapture(resources, ['Fh']);
  expect(JSON.stringify(resources).includes(OLD_SECRET)).toBe(!kept);
});

describe('a kept secret in a list AWS returns in another order', () => {
  const properties = { Columns: [{ Name: 'a' }, { Name: 'b' }] };
  const readback = {
    Columns: [
      { Name: 'b', Comment: 'public' },
      { Name: 'a', Comment: OLD_SECRET },
    ],
  };
  const leaves = [['Columns', 0, 'Comment']];
  const snapshot = {
    Columns: [
      { Name: 'a', Comment: '***' },
      { Name: 'b', Comment: 'public' },
    ],
  };

  it.each([
    ['positions without a snapshot', undefined, [['Columns', 0, 'Comment'], ['Columns', 1, 'Comment']]],
    ['positions of a snapshot in another order', snapshot, [['Columns', 1, 'Comment']]],
  ])('is found from %s', (_n, observedProperties, expected) => {
    const prior = { properties, observedMaskedLeaves: leaves, observedProperties };
    expect(leavesInOrderOf(readback, prior)).toEqual(expected);
    const written = withOffTemplateEchoesMasked(
      record(properties, { observedProperties: readback }),
      { readback },
      new Set(),
      [prior]
    );
    expect(JSON.stringify(written)).not.toContain(OLD_SECRET);
  });

  it.each([undefined, snapshot])('by an import that did not import it (snapshot: %#)', async (observed) => {
    const resources = {
      R: record(properties, {
        observedMaskedLeaves: leaves,
        ...(observed && { observedProperties: observed }),
      }),
    };
    await importCapture(resources, [], readback);
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  });

  const listed = (observedProperties: Record<string, unknown> | undefined) =>
    record(properties, {
      observedMaskedLeaves: leaves,
      ...(observedProperties && { observedProperties }),
    });
  const reads = { readCurrentState: async () => structuredClone(readback) } as never;

  it('by the deploy-start refresh', async () => {
    const rec = listed(undefined);
    const observed = capture(reads);
    observed.kickOffAutoRefreshObservedProperties({ Fh: rec }, {
      imports: [],
      outputReads: [],
    } as never);
    await observed.drainObservedCaptures({ Fh: rec }, { Fh: rec });
    expect(rec.observedMaskedLeaves).toContainEqual(['Columns', 1, 'Comment']);
  });

  it('after the template and AWS both reorder the list', () => {
    const next = withOffTemplateEchoesMasked(
      record({ Columns: [{ Name: 'b' }, { Name: 'a' }] }),
      {},
      new Set(),
      [listed(snapshot)]
    );
    expect(next.observedMaskedLeaves).toEqual([['Columns', 1, 'Comment']]);
  });

  it('after the template also switches the key spelling', () => {
    const next = withOffTemplateEchoesMasked(
      record({ [EXTENDED]: { Columns: [{ Name: 'b' }, { Name: 'a' }] } }),
      {},
      new Set(),
      [
        {
          properties: { [LEGACY]: properties },
          observedProperties: { [LEGACY]: snapshot },
          observedMaskedLeaves: [[LEGACY, 'Columns', 0, 'Comment']],
        },
      ]
    );
    expect(next.observedMaskedLeaves).toEqual([[EXTENDED, 'Columns', 1, 'Comment']]);
  });

  it.each([
    ['named by its snapshot', { properties, observedProperties: snapshot, observedMaskedLeaves: leaves }],
    ['named without a snapshot', { properties, observedMaskedLeaves: leaves }],
    [
      'known by its reference',
      { properties: { Columns: [{ Name: 'a', Comment: REFERENCE }, { Name: 'b' }] } },
    ],
  ])('after the template drops the whole item: %s', async (name, prior) => {
    const next = { Columns: [{ Name: 'b' }] };
    for (const order of [readback.Columns, [...readback.Columns].reverse()]) {
      const resources = { R: withOffTemplateEchoesMasked(record(next), {}, new Set(), [prior]) };
      await importCapture(resources, ['R'], { Columns: order });
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
      const deployed = withOffTemplateEchoesMasked(
        record(next, { observedProperties: { Columns: order } }),
        { readback: { Columns: order } },
        new Set(),
        [prior]
      );
      expect(JSON.stringify(deployed)).not.toContain(OLD_SECRET);
      if (name !== 'named without a snapshot') {
        expect(JSON.stringify(deployed)).toContain('public');
      }
    }
  });

  it.each([
    [{ properties: { Columns: [{ Name: 'a', Comment: REFERENCE }] } }],
    [{ properties, observedProperties: snapshot, observedMaskedLeaves: leaves }],
  ])('after the template replaces the list with a reference: %#', (prior) => {
    const read = { Columns: [{ Name: 'a', Comment: OLD_SECRET }] };
    const next = withOffTemplateEchoesMasked(
      record({ Columns: { Ref: 'P' } }, { observedProperties: read }),
      { readback: read },
      new Set(),
      [prior]
    );
    expect(JSON.stringify(next)).not.toContain(OLD_SECRET);
  });

  it('after the template empties the list', async () => {
    const tags = { Tags: [{ Key: 'z', Value: REFERENCE }] };
    const resources = {
      R: withOffTemplateEchoesMasked(record({ Tags: [] }), {}, new Set(), [{ properties: tags }]),
    };
    await importCapture(resources, ['R'], {
      Tags: [
        { Key: 'a', Value: 'public' },
        { Key: 'z', Value: OLD_SECRET },
      ],
    });
    expect(resources.R.observedProperties).toBeDefined();
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  });

  const refOf = { Name: 'a', Comment: REFERENCE };
  const held = { Name: 'a', Comment: OLD_SECRET };
  it.each([
    ['ahead of a kept scalar', { L: [REFERENCE, 'x'] }, { L: ['x'] }, { L: [OLD_SECRET, 'x'] }],
    [
      'ahead of a kept keyless item',
      { L: [{ Comment: REFERENCE }, { Comment: 'p' }] },
      { L: [{ Comment: 'p' }] },
      { L: [{ Comment: OLD_SECRET }, { Comment: 'p' }] },
    ],
    [
      'inside a dropped outer item',
      { L: [{ Name: 'o1', C: [refOf] }, { Name: 'o2' }] },
      { L: [{ Name: 'o2' }] },
      { L: [{ Name: 'o2' }, { Name: 'o1', C: [held] }] },
    ],
  ])('of a dropped item %s, on import and every later capture', async (_n, before, next, read) => {
    const existing = { R: record(before) };
    for (const known of [existing, undefined]) {
      const resources = {
        R: withOffTemplateEchoesMasked(record(next), {}, new Set(), [existing.R]),
      };
      await importCapture(resources, ['R'], read, known);
      expect(resources.R.observedProperties).toBeDefined();
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
      await importCapture(resources, [], read);
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    }
  });

  it('keeps the public items readable when the import knows the earlier record', async () => {
    const existing = { R: record({ Columns: [refOf, { Name: 'b' }] }) };
    const resources = {
      R: withOffTemplateEchoesMasked(record({ Columns: [{ Name: 'b' }] }), {}, new Set(), [existing.R]),
    };
    const read = { Columns: [{ Name: 'c', Comment: 'public' }, { Name: 'b' }, held] };
    await importCapture(resources, ['R'], read, existing);
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    expect(JSON.stringify(resources)).toContain('public');
  });

  const target = (Id: string, Input: string) => ({ Id, Input });
  it.each([
    ['dropped', [target('b', 'bb')]],
    ['replaced by another', [target('c', 'cc'), target('b', 'bb')]],
  ])('of an item no key identifies, %s, in either order', async (_n, next) => {
    const existing = { R: record({ Targets: [target('a', REFERENCE), target('b', 'bb')] }) };
    const live = [target('a', OLD_SECRET), target('b', 'bb')];
    for (const read of [{ Targets: live }, { Targets: [...live].reverse() }]) {
      const resources = {
        R: withOffTemplateEchoesMasked(record({ Targets: next }), {}, new Set(), [existing.R]),
      };
      await importCapture(resources, ['R'], read, existing);
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
      expect(JSON.stringify(resources.R.observedProperties)).toContain('bb');
      await importCapture(resources, [], { Targets: [...read.Targets].reverse() });
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
      expect(JSON.stringify(resources.R.observedProperties)).toContain('bb');
    }
  });

  describe('a removed member of a changed list item', () => {
    const item = (Retries: number, extra = {}) => ({ Id: 'a', Arn: 'arn', Retries, ...extra });
    const write = (
      read: Record<string, unknown>,
      removed: Record<string, unknown>,
      next: Record<string, unknown> = { Targets: [item(2)] },
      extra: Record<string, unknown> = {},
      prior: unknown[] = [record({ Targets: [item(1, removed)] })]
    ) =>
      withOffTemplateEchoesMasked(
        record(next, { observedProperties: read, ...extra }),
        { readback: read },
        new Set(),
        prior as never
      );

    it('masks it whole when its value is a list', () => {
      const read = { Targets: [item(2, { Groups: [OLD_SECRET, 'other'] })] };
      const written = write(read, { Groups: [REFERENCE] });
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
    });

    it('leaves a list member another item declares', () => {
      const declared = { Retries: 5, Groups: ['public-group'] };
      const read = {
        Targets: [
          { ...structuredClone(declared), Mode: 'x' },
          { Retries: 2, Groups: [OLD_SECRET], Mode: 'x' },
        ],
      };
      const written = write(read, {}, { Targets: [{ Retries: 2 }, declared] }, {}, [
        record({ Targets: [{ Retries: 1, Groups: [REFERENCE] }, declared] }),
      ]);
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
      expect(JSON.stringify(written.observedProperties)).toContain('public-group');
      expect(written.observedMaskedLeaves).toEqual([['Targets', 1, 'Groups']]);
    });

    it('masks the same value where AWS echoes it elsewhere', () => {
      const read = { Targets: [item(2, { RoleArn: OLD_SECRET })], RoleArn: OLD_SECRET };
      const written = write(read, { RoleArn: REFERENCE });
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
    });

    it('masks a duplicate though another item declares the member', () => {
      const other = { RoleArn: 'public-role' };
      const read = { Targets: [{ Input: '{}', RoleArn: OLD_SECRET }, other], RoleArn: OLD_SECRET };
      const written = write(read, {}, { Targets: [{ Input: '{}' }, other] }, {}, [
        record({ Targets: [{ Input: REFERENCE, RoleArn: REFERENCE }, other] }),
      ]);
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
      expect(JSON.stringify(written.observedProperties)).toContain('public-role');
    });

    it('leaves a declared block whose default AWS omits', () => {
      const other = { Id: 'b', C: { Label: 'public', Enabled: true } };
      const read = { L: [{ Id: 'a', C: { Enabled: true } }, { Id: 'b', C: { Label: 'public' } }] };
      const written = write(read, {}, { L: [{ Id: 'a' }, other] }, {}, [
        record({ L: [{ Id: 'a', C: { Token: REFERENCE } }, other] }),
      ]);
      expect((written.observedProperties as typeof read).L[1]).toEqual(read.L[1]);
    });

    it('keeps the position of a removed block the first read returns empty', () => {
      const other = { Id: 't2', Http: { Auth: 'pub', Path: 'x' } };
      const next = { Targets: [{ Id: 't1', Input: 'y' }, other] };
      const read = (Http: object) => ({ Targets: [{ ...other }, { Id: 't1', Input: 'y', Http }] });
      const first = write(read({}), {}, next, {}, [
        record({ Targets: [{ Id: 't1', Input: 'x', Http: { Auth: REFERENCE } }, other] }),
      ]);
      const later = write(
        read({ Auth: OLD_SECRET }),
        {},
        next,
        { observedMaskedLeaves: first.observedMaskedLeaves },
        []
      );
      expect(JSON.stringify(later.observedProperties)).not.toContain(OLD_SECRET);
    });

    it('masks an echo of the value an import finds', () => {
      const read = { Targets: [item(2, { RoleArn: OLD_SECRET })], LastRole: OLD_SECRET };
      const written = withOffTemplateEchoesMasked(
        record({ Targets: [item(2)] }, { observedProperties: read }),
        { readback: read },
        new Set(),
        [record({ Targets: [item(1, { RoleArn: REFERENCE })] })],
        true
      );
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
    });

    it.each([
      ['a-', 'b-'],
      ['', 'pre-'],
      ['pre-', ''],
    ])('masks an echo of each value an import finds after %j and %j', (one, two) => {
      const read = {
        L: [
          { R: 7, V: `${one}first-old-value` },
          { R: 8, V: `${two}second-old-value` },
        ],
        E1: 'x-first-old-value',
        E2: 'x-second-old-value',
      };
      const written = withOffTemplateEchoesMasked(
        record({ L: [{ R: 7 }, { R: 8 }] }, { observedProperties: read }),
        { readback: read },
        new Set(),
        [
          record({
            L: [
              { R: 1, V: `${one}${REFERENCE}` },
              { R: 2, V: `${two}${REFERENCE}` },
            ],
          }),
        ],
        true
      );
      expect(JSON.stringify(written.observedProperties)).not.toContain('old-value');
    });

    it.each([false, true])('scans a long list of resolved values once (import: %s)', (unsent) => {
      const list = (each: (i: number) => object) => ({
        Targets: Array.from({ length: 800 }, (_, i) => each(i)),
      });
      const read = list((i) => ({ D: `b${799 - i}`, V: '***' }));
      const start = performance.now();
      const written = withOffTemplateEchoesMasked(
        record(
          list((i) => ({ D: `b${i}` })),
          { observedProperties: read }
        ),
        { readback: list((i) => ({ D: `b${799 - i}`, V: `${OLD_SECRET}-${i}` })) },
        new Set(),
        [record(list((i) => ({ D: `a${i}`, V: `${OLD_SECRET}-${i}` })))],
        unsent
      );
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(JSON.stringify(written)).not.toContain(OLD_SECRET);
    });

    it('masks a nested list on a later read when the first read omits it', () => {
      const tags = (Value: string) => ({ Tags: [{ Key: 'x', Value }] });
      const first = write({ Targets: [item(2)] }, tags(REFERENCE));
      const later = write(
        { Targets: [item(2, tags(OLD_SECRET))] },
        {},
        { Targets: [item(2)] },
        { observedMaskedLeaves: first.observedMaskedLeaves },
        []
      );
      expect(JSON.stringify(later.observedProperties)).not.toContain(OLD_SECRET);
    });

    it('answers a long list that cannot be paired in one pass', () => {
      const list = (each: (i: number) => object) => ({
        Targets: Array.from({ length: 800 }, (_, i) => each(i)),
      });
      const read = list((i) => ({ D: `b${799 - i}`, V: `${OLD_SECRET}-${i}` }));
      const next = list((i) => ({ D: `b${i}` }));
      const start = performance.now();
      const written = write(read, {}, next, {}, [
        record(list((i) => ({ D: `a${i}`, V: REFERENCE }))),
      ]);
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(JSON.stringify(written.observedProperties)).not.toContain(OLD_SECRET);
    });

    it('masks it on a later read when the first read omits it', () => {
      const first = write({ Targets: [item(2)] }, { RoleArn: REFERENCE });
      expect(first.observedProperties).toEqual({ Targets: [item(2)] });
      const later = write(
        { Targets: [item(2, { RoleArn: OLD_SECRET })] },
        {},
        { Targets: [item(2)] },
        { observedMaskedLeaves: first.observedMaskedLeaves },
        []
      );
      expect(later.observedProperties).toEqual({ Targets: [item(2, { RoleArn: '***' })] });
    });
  });

  it('masks a removed member AWS keeps, though its list item changed beside it', () => {
    const item = (Retries: number, extra = {}) => ({ Id: 'a', Arn: 'arn', Retries, ...extra });
    const next = { Targets: [item(2)] };
    const read = { Targets: [item(2, { RoleArn: OLD_SECRET })] };
    const written = withOffTemplateEchoesMasked(
      record(next, { observedProperties: read }),
      { readback: read },
      new Set(),
      [record({ Targets: [item(1, { RoleArn: REFERENCE })] })]
    );
    expect(written.observedProperties).toEqual({ Targets: [item(2, { RoleArn: '***' })] });
  });

  it('leaves a value the new template declares in the place of a secret', () => {
    const next = { L: [{ Kind: 'x', Comment: 'public' }] };
    const written = withOffTemplateEchoesMasked(
      record(next, { observedProperties: next }),
      { readback: next },
      new Set(),
      [record({ L: [{ Kind: 'x', Comment: REFERENCE }] })]
    );
    expect(written.observedProperties).toEqual(next);
  });

  it('of a whole legacy block, which AWS reports under the other key', async () => {
    const existing = { Fh: record(template(REFERENCE)) };
    const http = { HttpEndpointDestinationConfiguration: { RetryOptions: {} } };
    const resources = {
      Fh: withOffTemplateEchoesMasked(record(http), {}, new Set(), [existing.Fh]),
    };
    await importCapture(resources, ['Fh'], { ...http, [EXTENDED]: { Prefix: OLD_SECRET } }, existing);
    expect(resources.Fh.observedProperties).toBeDefined();
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  });

  it.each([
    [{ D: REFERENCE }, { D: 'plain' }, { D: OLD_SECRET }],
    [{ L: [{ Name: 'a', C: REFERENCE }] }, { L: [{ Name: 'a', C: 'plain' }] }, { L: [{ Name: 'a', C: OLD_SECRET }] }],
  ])('of a reference the template replaced with a literal, on import: %#', async (before, next, read) => {
    const existing = { R: record(before) };
    const resources = {
      R: withOffTemplateEchoesMasked(record(next), {}, new Set(), [existing.R]),
    };
    await importCapture(resources, ['R'], read, existing);
    expect(resources.R.observedProperties).toBeDefined();
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    await importCapture(resources, [], read);
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    await importCapture(resources, ['R'], next, existing);
    expect(resources.R.observedProperties).toEqual(next);
  });

  it.each([
    ['its reference', {}, REFERENCE],
    ['its recorded position', { noEchoLeaves: [['L', 0, 'S']] }, '***'],
  ])('of a key removed inside a list AWS returns in another order, known by %s', async (_n, extra, held) => {
    const existing = { R: record({ L: [{ Kind: 'x', S: held }, { Kind: 'y' }] }, extra) };
    const next = { L: [{ Kind: 'x' }, { Kind: 'y' }] };
    const read = { L: [{ Kind: 'y' }, { Kind: 'x', S: OLD_SECRET }] };
    const resources = {
      R: withOffTemplateEchoesMasked(record(next), {}, new Set(), [existing.R]),
    };
    await importCapture(resources, ['R'], read, existing);
    expect(resources.R.observedProperties).toBeDefined();
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    await importCapture(resources, [], read);
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
    const deployed = withOffTemplateEchoesMasked(
      record(next, { observedProperties: read }),
      { readback: read },
      new Set(),
      [existing.R]
    );
    expect(JSON.stringify(deployed)).not.toContain(OLD_SECRET);
  });

  it('of a key removed there, which only this write knows to be secret', () => {
    const written = withOffTemplateEchoesMasked(
      record(
        { L: [{ Kind: 'x' }, { Kind: 'y' }] },
        { observedProperties: { L: [{ Kind: 'y' }, { Kind: 'x', S: '***' }] } }
      ),
      { readback: { L: [{ Kind: 'y' }, { Kind: 'x', S: OLD_SECRET }] } },
      new Set(),
      [record({ L: [{ Kind: 'x', S: OLD_SECRET }, { Kind: 'y' }] })]
    );
    expect(written.observedMaskedLeaves).toEqual([['L', 1, 'S']]);
  });

  it('of a reference the template replaced with a literal, after a failed read', async () => {
    const existing = { S: 0, resources: { R: record({ L: [{ Name: 'b' }, { Name: 'a', C: REFERENCE }] }) } };
    const next = { L: [{ Name: 'a', C: 'plain' }, { Name: 'b' }] };
    const resources = { R: withPriorSecretPositions(existing as never, 'R', record(next)) };
    await importCapture(resources, [], { L: [{ Name: 'b' }, { Name: 'a', C: OLD_SECRET }] });
    expect(resources.R.observedProperties).toBeDefined();
    expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
  });

  it.each([true, false])('of a block the template removed, then declared again (read: %s)', async (readsFirst) => {
    const vars = (Variables: Record<string, string>) => ({ Environment: { Variables } });
    const read = vars({ MODE: 'live', TOKEN: OLD_SECRET });
    let known = { R: record(vars({ TOKEN: REFERENCE })) };
    for (const next of [{}, vars({ MODE: 'live' })]) {
      const resources = {
        R: withPriorSecretPositions({ resources: known } as never, 'R', record(next)),
      };
      if (readsFirst) await importCapture(resources, ['R'], read, known);
      expect(JSON.stringify(resources)).not.toContain(OLD_SECRET);
      known = resources;
    }
    await importCapture(known, [], read);
    expect(known.R.observedProperties).toEqual(vars({ MODE: 'live', TOKEN: '***' }));
  });

  it.each([
    [
      'a respelled member beside a changed item',
      { L: [{ K: 'x', C: REFERENCE }, { K: 'y', C: 'd' }] },
      { L: [{ K: 'z', C: 'c' }, { K: 'y', C: 'd' }] },
      { L: [{ K: 'z', C: 'C/' }, { K: 'y', C: 'D/' }] },
      [],
    ],
    [
      'a respelled literal in the place of a secret',
      { L: [{ V: REFERENCE, P: 1 }] },
      { L: [{ V: 'lit', P: 1 }] },
      { L: [{ V: 'LIT', P: 1 }] },
      [],
    ],
    [
      'a respelled member beside a removed one',
      { L: [{ V: REFERENCE, W: 'w' }, { V: 'pub1' }] },
      { L: [{ W: 'w' }, { V: 'pub1' }] },
      { L: [{ W: 'w' }, { V: 'PUB1' }] },
      [],
    ],
    ['a kept position declared again', {}, { D: 'plain' }, { D: 'PLAIN' }, [['D']]],
  ])('a deploy leaves readable: %s', (_n, before, next, read, positions) => {
    const extra = positions.length > 0 ? { observedMaskedLeaves: positions } : {};
    const prior = record(before, extra);
    let written = record(next, { observedProperties: read, ...extra });
    let generation = prior;
    for (let save = 0; save < 2; save++) {
      written = withOffTemplateEchoesMasked(written, { readback: read }, new Set(), [generation]);
      generation = written;
      expect(written.observedProperties).toEqual(read);
    }
  });

  it('of a literal no deploy sent, when a deploy changes another key', () => {
    const extra = { observedMaskedLeaves: [['D']] };
    const read = { D: OLD_SECRET, N: 2 };
    const written = withOffTemplateEchoesMasked(
      record({ D: 'plain', N: 2 }, { observedProperties: read, ...extra }),
      { readback: read },
      new Set(),
      [record({ D: 'plain', N: 1 }, extra)]
    );
    expect(written.observedProperties).toEqual({ D: '***', N: 2 });
  });

  it('adds an item to a long list with no secret without comparing every pair', () => {
    const rules = (n: number) => Array.from({ length: n }, (_, i) => ({ Port: i, Cidr: `10.0.${i}.0/24` }));
    const read = { L: rules(401) };
    const started = performance.now();
    withOffTemplateEchoesMasked(record(read, { observedProperties: read }), { readback: read }, new Set(), [
      record({ L: rules(400) }),
    ]);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('leaves a literal a deploy sent readable where AWS respells it', () => {
    const read = { D: 'PLAIN' };
    const written = withOffTemplateEchoesMasked(
      record({ D: 'plain' }, { observedProperties: read }),
      { readback: read },
      new Set(),
      [record({ D: REFERENCE })]
    );
    expect(written.observedProperties).toEqual(read);
  });

  it('by state refresh-observed', async () => {
    const saved: string[] = [];
    await refreshObservedForStack(
      'S',
      'us-east-1',
      {
        getState: async () => ({
          state: {
            version: STATE_SCHEMA_VERSION_CURRENT,
            stackName: 'S',
            region: 'us-east-1',
            resources: { Fh: listed(snapshot) },
            outputs: {},
            lastModified: 0,
          },
          etag: 'e',
        }),
        saveState: async (_s: string, _r: string, state: unknown) => {
          saved.push(JSON.stringify(state));
          return 'e2';
        },
      } as never,
      { acquireLock: async () => true, releaseLock: async () => {}, getLockInfo: async () => null } as never,
      { shouldSkipResource: () => false, getProviderFor: () => ({ provider: reads, provisionedBy: 'sdk' }) } as never,
      { dryRun: false, logger: { info() {}, warn() {}, debug() {}, error() {} } as never }
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain('public');
    expect(saved[0]).not.toContain(OLD_SECRET);
  });
});
