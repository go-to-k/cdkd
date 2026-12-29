/**
 * go-to-k/cdkd#8468: `cdkd import` records the route a fresh deploy of the same
 * template takes. It routed on the type alone, so a template declaring a
 * property the SDK provider leaves to Cloud Control (a Firehose
 * `SnowflakeDestinationConfiguration`) was recorded `sdk`. Routing the import
 * by the template alone broke auto-import by template name (Cloud Control
 * finds nothing without an id), so such a resource is found the way the SDK
 * route finds it and read through Cloud Control by that id, or refused with
 * the `--resource` remedy when Cloud Control cannot read that id.
 *
 * Generated over every registered SDK type and several bags per type (every
 * schema key, none, each key that alone routes to Cloud Control, and that key
 * resolving to `AWS::NoValue`). Only each SDK provider's `import` is stubbed;
 * the Cloud Control import is the real one over a mocked client.
 */
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  // No registry reachable: identifiers come from the committed snapshot.
  return {
    ...original,
    describeTypeWithThrottleRetry: vi.fn(async () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    }),
  };
});

import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { SDK_UNMODELLED_NESTED_PATHS } from '../../../src/provisioning/sdk-unmodelled-nested-paths.js';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import { importRouteFor } from '../../../src/provisioning/provider-registry/import-route.js';
import type { ImportRow } from '../../../src/cli/commands/import/types.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const classes = await loadProviderClasses();
const registry = new ProviderRegistry();
registerAllProviders(registry, classes);

const FOUND = 'found-8468';
const ccSend = vi.fn();
const cc = registry.getCloudControlProvider();
(cc as unknown as { cloudControlClient: { send: typeof ccSend } }).cloudControlClient = {
  send: ccSend,
};

const sdkImports = new Map<string, ReturnType<typeof vi.fn>>();
const SDK_TYPES = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk' && TOP_LEVEL_PROPERTIES.has(type))
  .sort();
const stubs = new Map<ResourceProvider, ReturnType<typeof vi.fn>>();
for (const type of SDK_TYPES) {
  const provider = registry.getProvider(type);
  if (provider.import === undefined && !stubs.has(provider)) continue;
  // One provider instance can serve several types: one stub answers for all.
  let stub = stubs.get(provider);
  if (stub === undefined) {
    stub = vi.fn(async () => ({ physicalId: FOUND, attributes: { Sdk: 'read' } }));
    provider.import = stub as unknown as ResourceProvider['import'];
    stubs.set(provider, stub);
  }
  sdkImports.set(type, stub);
}

beforeEach(() => {
  ccSend.mockReset();
  ccSend.mockImplementation(async (command: { input: { Identifier: string } }) => ({
    ResourceDescription: { Identifier: command.input.Identifier, Properties: '{}' },
  }));
  for (const stub of stubs.values()) stub.mockClear();
});

type Bag = Record<string, unknown>;

/** The deploy's resolved bag: at any depth, a value resolving to `AWS::NoValue` is absent. */
function resolved(bag: Bag, conditions: Record<string, boolean>): Bag {
  const pick = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(pick).filter((v) => v !== undefined);
    const v = value as Record<string, unknown>;
    if (v['Ref'] === 'AWS::NoValue') return undefined;
    const args = v['Fn::If'] as [string, unknown, unknown] | undefined;
    if (args !== undefined) {
      return Object.hasOwn(conditions, args[0]) ? pick(conditions[args[0]] ? args[1] : args[2]) : value;
    }
    return Object.fromEntries(
      Object.entries(v)
        .map(([key, inner]) => [key, pick(inner)] as const)
        .filter(([, inner]) => inner !== undefined)
    );
  };
  return pick(bag) as Bag;
}

/** What a fresh deploy of the bag records, or the type's route when it refuses as unroutable. */
function deployRoute(type: string, bag: Bag) {
  try {
    return registry.getProviderFor({ resourceType: type, properties: bag, quiet: true });
  } catch (error) {
    if (registry.ccRouteUnavailableReason(type) === undefined) throw error;
    return registry.getProviderFor({ resourceType: type, quiet: true });
  }
}

/** `{a: {b: leaf}}` for the dotted path `a.b`. */
function nestedAt(path: string, leaf: unknown): Bag {
  return path
    .split('.')
    .reverse()
    .reduce<unknown>((inner, key) => ({ [key]: inner }), leaf) as Bag;
}

const run = (
  type: string,
  properties: Bag,
  extra: {
    override?: string;
    conditions?: Record<string, boolean>;
    previous?: { properties?: Bag; provisionedBy?: 'sdk' | 'cc-api' };
    registry?: ProviderRegistry;
  } = {}
): Promise<ImportRow> =>
  importOne({
    logicalId: 'R',
    resource: { Type: type, Properties: properties },
    stackName: 'S',
    region: 'us-east-1',
    providerRegistry: extra.registry ?? registry,
    ...(extra.previous !== undefined && { previous: extra.previous }),
    override: extra.override,
    overrides: new Map(),
    ...(extra.conditions !== undefined && { conditions: extra.conditions }),
  });

const ccRoutes = (type: string, bag: Bag): boolean =>
  deployRoute(type, bag).provisionedBy === 'cc-api';

/** Every bag the generated cases import, per type. */
function bagsOf(type: string): Array<{ bag: Bag; conditions: Record<string, boolean> }> {
  const keys = TOP_LEVEL_PROPERTIES.get(type) ?? [];
  const out: Array<{ bag: Bag; conditions: Record<string, boolean> }> = [
    { bag: Object.fromEntries(keys.map((key) => [key, 'x'])), conditions: {} },
    { bag: {}, conditions: {} },
  ];
  for (const key of keys) {
    if (!ccRoutes(type, { [key]: 'x' })) continue;
    out.push({ bag: { [key]: 'x' }, conditions: {} });
    out.push({ bag: { [key]: { Ref: 'AWS::NoValue' } }, conditions: {} });
    const behindIf = { [key]: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'x'] } };
    out.push({ bag: behindIf, conditions: { C: true } });
    out.push({ bag: behindIf, conditions: { C: false } });
  }
  // A nested member the SDK provider does not send routes too (#6690): the
  // member, the member as `AWS::NoValue`, and its block behind a decided `Fn::If`.
  for (const path of SDK_UNMODELLED_NESTED_PATHS[type] ?? []) {
    const [top, ...rest] = path.split('.');
    out.push({ bag: nestedAt(path, 'x'), conditions: {} });
    out.push({ bag: nestedAt(path, { Ref: 'AWS::NoValue' }), conditions: {} });
    if (rest.length === 0) continue;
    const block = nestedAt(rest.join('.'), 'x');
    const behindIf = { [top!]: { 'Fn::If': ['C', block, { Ref: 'AWS::NoValue' }] } };
    out.push({ bag: behindIf, conditions: { C: true } });
    out.push({ bag: behindIf, conditions: { C: false } });
    const memberIf = nestedAt(path, { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'x'] });
    out.push({ bag: memberIf, conditions: { C: true } });
    out.push({ bag: memberIf, conditions: { C: false } });
  }
  return out;
}

async function expectAsDeploy(type: string, bag: Bag, conditions: Record<string, boolean>) {
  const route = deployRoute(type, resolved(bag, conditions));
  const row = await run(type, bag, { conditions });
  const label = `${type} ${JSON.stringify(bag)} ${JSON.stringify(conditions)}`;
  if (route.provider.import === undefined) {
    expect(row.outcome, label).toBe('skipped-no-impl');
    return;
  }
  if (route.provisionedBy === 'sdk') {
    expect(row.outcome, label).toBe('imported');
    expect(row.provisionedBy, label).toBe('sdk');
    expect(ccSend, label).not.toHaveBeenCalled();
    return;
  }
  // A Cloud Control route: never recorded `sdk`, the layer its deploy does not use.
  expect(row.provisionedBy, label).not.toBe('sdk');
  const sdk = sdkImports.get(type);
  if (route.ccRouteReason === undefined || sdk === undefined) {
    expect(row.outcome, label).toBe('skipped-not-found');
    return;
  }
  expect(sdk, label).toHaveBeenCalledTimes(1);
  if (row.outcome === 'failed') {
    // A composite identifier the template cannot complete: refused with the
    // remedy before any read. The mocked Cloud Control reads every id, so the
    // could-not-read refusal is never right here.
    expect(row.reason, label).toMatch(/--resource/);
    expect(row.reason, label).not.toMatch(/found nothing by/);
    expect(ccSend, label).not.toHaveBeenCalled();
    return;
  }
  expect(row.outcome, `${label} ${row.reason}`).toBe('imported');
  expect(row.provisionedBy, label).toBe('cc-api');
  const identifier = (ccSend.mock.calls[0]![0] as { input: { Identifier: string } }).input
    .Identifier;
  // The found id, completed from the template; or, when the template declares
  // every identifier field, the composite the template alone names (#3672).
  const segments = identifier.split('|');
  if (!segments.includes(FOUND)) expect(segments.every((s) => s === 'x'), label).toBe(true);
  expect(row.physicalId, label).toBe(identifier);
  // Cloud Control's model, not the SDK provider's read.
  expect(row.attributes?.['Sdk'], label).toBeUndefined();
}

describe('cdkd import records the route a deploy of the template takes (#8468)', () => {
  it('covers the SDK types, Cloud Control routes among them', () => {
    // Literal floors, so an emptied registry or schema map cannot pass vacuously.
    expect(SDK_TYPES.length).toBeGreaterThanOrEqual(150);
    const toCc = SDK_TYPES.filter((type) => bagsOf(type).length > 2);
    expect(toCc.length).toBeGreaterThanOrEqual(20);
    expect(toCc).toContain('AWS::KinesisFirehose::DeliveryStream');
    expect(toCc).toContain('AWS::Route53::HostedZone');
  });

  it.each(SDK_TYPES)('%s', async (type) => {
    for (const { bag, conditions } of bagsOf(type)) {
      ccSend.mockClear();
      for (const stub of stubs.values()) stub.mockClear();
      await expectAsDeploy(type, bag, conditions);
    }
  });
});

describe('an Fn::If on a condition import cannot decide (#8468)', () => {
  // A parameter-reading condition, or a nested child's parent-fed one: the
  // route takes what either branch declares, so a block a deploy selecting
  // either branch sends to Cloud Control is imported there.
  const undecided = SDK_TYPES.flatMap((type) =>
    bagsOf(type)
      .filter(({ conditions }) => conditions['C'] === true)
      .map(({ bag }) => [type, bag] as const)
  );

  it('has rows, a nested block among them', () => {
    expect(undecided.length).toBeGreaterThanOrEqual(20);
    expect(undecided.map(([type]) => type)).toContain('AWS::Route53::HostedZone');
  });

  it.each(undecided)('%s %j', async (type, bag) => {
    const either =
      ccRoutes(type, resolved(bag, { C: true })) || ccRoutes(type, resolved(bag, { C: false }));
    const row = await run(type, bag);
    if (row.outcome === 'imported') {
      expect(row.provisionedBy).toBe(either ? 'cc-api' : 'sdk');
    } else {
      expect(either).toBe(true);
    }
  });

  it('keeps a container beside an unresolved branch, so its members still route', async () => {
    const row = await run('AWS::Route53::HostedZone', {
      Name: 'example.com',
      HostedZoneConfig: {
        'Fn::If': ['P', { Ref: 'SomeParam' }, { Comment: 'c', HostedZoneTier: 'x' }],
      },
    });
    expect(row.provisionedBy).toBe('cc-api');
  });

  it.each([
    [['x'], ['y'], ['x']],
    [{ A: 1 }, { B: 2 }, { A: 1 }],
  ])('compares no union of %j and %j against the record %j (#3713 baseline)', (a, b, recorded) => {
    const decision = importRouteFor(
      registry,
      'AWS::SQS::Queue',
      { Bogus8468: { 'Fn::If': ['IsProd', a, b] } },
      { previous: { properties: { Bogus8468: recorded }, provisionedBy: 'sdk' }, quiet: true }
    );
    expect(decision.provisionedBy).toBe('sdk');
  });

  it('compares neither of two different leaves against the record (#3713 baseline)', () => {
    const decision = importRouteFor(
      registry,
      'AWS::SQS::Queue',
      { Bogus8468: { 'Fn::If': ['IsProd', 'a', 'b'] } },
      { previous: { properties: { Bogus8468: 'b' }, provisionedBy: 'sdk' }, quiet: true }
    );
    expect(decision.provisionedBy).toBe('sdk');
  });

  it('routes a hosted zone block behind an undecided Fn::If to Cloud Control', async () => {
    const row = await run('AWS::Route53::HostedZone', {
      Name: 'example.com',
      HostedZoneConfig: {
        'Fn::If': ['P', { Comment: 'c', HostedZoneTier: 'x' }, { Ref: 'AWS::NoValue' }],
      },
    });
    expect(row.provisionedBy).toBe('cc-api');
  });
});

describe('a Firehose stream with a Snowflake destination (#8468)', () => {
  const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
  const bag = {
    DeliveryStreamName: 'stream',
    SnowflakeDestinationConfiguration: { AccountUrl: 'https://a.snowflakecomputing.com' },
  };

  it('is found by its name the SDK way and recorded cc-api by its Cloud Control id', async () => {
    const row = await run(TYPE, bag);
    expect(sdkImports.get(TYPE)).toHaveBeenCalledTimes(1);
    expect(ccSend).toHaveBeenCalledTimes(1);
    expect(ccSend.mock.calls[0]![0].input).toEqual({ TypeName: TYPE, Identifier: FOUND });
    expect(row).toMatchObject({ outcome: 'imported', physicalId: FOUND, provisionedBy: 'cc-api' });
  });

  it('is refused, naming the Cloud Control identifier, when Cloud Control cannot read that id', async () => {
    ccSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    const row = await run(TYPE, bag);
    expect(row.outcome).toBe('failed');
    expect(row.reason).toContain('SnowflakeDestinationConfiguration');
    expect(row.reason).toContain("--resource R='<physicalId>'");
    expect(row.reason).toContain('(DeliveryStreamName)');
    expect(row.provisionedBy).toBeUndefined();
  });

  it('masks a name taken from a secret in Cloud Control error text and the listing', async () => {
    const secretName = 'stream-name-from-secret-8468';
    const named = {
      ...bag,
      DeliveryStreamName: '{{resolve:secretsmanager:stream-name:SecretString:name}}',
    };
    sdkImports.get(TYPE)!.mockResolvedValueOnce({ physicalId: secretName, attributes: {} });
    ccSend.mockRejectedValueOnce(
      Object.assign(new Error(`denied reading ${secretName}`), { name: 'AccessDeniedException' })
    );
    const failed = await run(TYPE, named);
    expect(failed.outcome).toBe('failed');
    expect(failed.reason).not.toContain(secretName);

    sdkImports.get(TYPE)!.mockResolvedValueOnce({ physicalId: secretName, attributes: {} });
    const imported = await run(TYPE, named);
    expect(imported).toMatchObject({ outcome: 'imported', physicalId: secretName });
    expect(imported.physicalIdShown).toBeDefined();
    expect(imported.physicalIdShown).not.toContain(secretName);
  });

  it('is not found when the SDK way finds nothing, as before', async () => {
    sdkImports.get(TYPE)!.mockResolvedValueOnce(null);
    const row = await run(TYPE, bag);
    expect(row.outcome).toBe('skipped-not-found');
    expect(ccSend).not.toHaveBeenCalled();
  });

  it('reads a --resource id through Cloud Control alone', async () => {
    const row = await run(TYPE, bag, { override: 'given' });
    expect(sdkImports.get(TYPE)).not.toHaveBeenCalled();
    expect(ccSend.mock.calls[0]![0].input).toEqual({ TypeName: TYPE, Identifier: 'given' });
    expect(row).toMatchObject({ outcome: 'imported', physicalId: 'given', provisionedBy: 'cc-api' });
  });

  it('stays on the SDK route when the destination resolves to AWS::NoValue', async () => {
    const noValue = {
      DeliveryStreamName: 'stream',
      SnowflakeDestinationConfiguration: {
        'Fn::If': ['Off', { Ref: 'AWS::NoValue' }, { AccountUrl: 'u' }],
      },
    };
    expect((await run(TYPE, noValue, { conditions: { Off: true } })).provisionedBy).toBe('sdk');
    // A condition import cannot decide keeps the key, as `cdkd diff` routes it.
    expect((await run(TYPE, noValue)).provisionedBy).toBe('cc-api');
  });
});

describe('a re-import, and the deploy opt-out (#8468)', () => {
  it('names the Cloud Control identifier when a --resource id is not one', async () => {
    ccSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    const row = await run(
      'AWS::Logs::LogGroup',
      { LogGroupName: 'g', ResourcePolicyDocument: {} },
      { override: 'arn:aws:logs:us-east-1:000000000000:log-group:g' }
    );
    expect(row.outcome).toBe('skipped-not-found');
    expect(row.reason).toContain('Cloud Control found nothing by that id');
    expect(row.reason).toContain('(LogGroupName)');
  });

  const TYPE = 'AWS::Logs::LogGroup';

  it('keeps a cc-api record on Cloud Control, found the SDK way, as a deploy keeps it', async () => {
    const row = await run(
      TYPE,
      { LogGroupName: 'g' },
      { previous: { properties: { LogGroupName: 'g', ResourcePolicyDocument: {} }, provisionedBy: 'cc-api' } }
    );
    expect(sdkImports.get(TYPE)).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ outcome: 'imported', physicalId: FOUND, provisionedBy: 'cc-api' });
  });

  it('names the record as the cause when Cloud Control cannot read the found id', async () => {
    ccSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    const row = await run(TYPE, { LogGroupName: 'g' }, { previous: { provisionedBy: 'cc-api' } });
    expect(row.outcome).toBe('failed');
    expect(row.reason).toContain('its state record is on Cloud Control');
  });

  it('says which read failed when Cloud Control refuses what the SDK route never asked', async () => {
    ccSend.mockRejectedValue(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }));
    const row = await run(TYPE, { LogGroupName: 'g', ResourcePolicyDocument: {} });
    expect(row.outcome).toBe('failed');
    expect(row.reason).toContain('its Cloud Control import failed');
    expect(row.reason).toContain('ResourcePolicyDocument');
  });

  it('imports through the SDK provider under --prefer-sdk-route, as a deploy routes it', async () => {
    const preferring = new ProviderRegistry();
    registerAllProviders(preferring, classes);
    preferring.allowUnsupportedProperties([`${TYPE}:ResourcePolicyDocument`]);
    const stub = vi.fn(async () => ({ physicalId: 'g', attributes: {} }));
    preferring.getProvider(TYPE).import = stub as unknown as ResourceProvider['import'];
    const row = await run(TYPE, { LogGroupName: 'g', ResourcePolicyDocument: {} }, { registry: preferring });
    expect(row).toMatchObject({ outcome: 'imported', provisionedBy: 'sdk' });
    expect(ccSend).not.toHaveBeenCalled();
  });
});

describe('a template no route can manage (#8468)', () => {
  it('throws any other routing refusal rather than recording the type route', () => {
    const refusing = {
      getProviderFor: vi.fn((input: { properties?: Bag }) => {
        if (input.properties !== undefined) throw new Error('some other refusal');
        return { provider: {} as ResourceProvider, provisionedBy: 'sdk' as const };
      }),
      ccRouteUnavailableReason: () => undefined,
    };
    expect(() => importRouteFor(refusing, 'AWS::S3::Bucket', {})).toThrow('some other refusal');
  });

  it('keeps a nested stack with SDK-unwired keys unsupported, not failed', async () => {
    const row = await run('AWS::CloudFormation::Stack', {
      TemplateURL: 'https://example.com/t.json',
      TimeoutInMinutes: 5,
      NotificationARNs: ['arn:aws:sns:us-east-1:111111111111:t'],
    });
    expect(row.outcome).toBe('skipped-no-impl');
  });
});

it.each(['sdk', 'cc-api'] as const)('retries a throttled lookup (%s)', async (provisionedBy) => {
  guardReadRetryDelays.sleep = async () => {};
  let calls = 0;
  const provider = {
    import: async () => {
      if (++calls === 1) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      return { physicalId: 'q', attributes: {} };
    },
  };
  const row = await run('AWS::SQS::Queue', {}, {
    override: 'q',
    registry: {
      hasProvider: () => true,
      getProviderFor: () => ({ provider, provisionedBy }),
      getProvider: () => provider,
      ccRouteUnavailableReason: () => undefined,
    } as unknown as ProviderRegistry,
  });
  expect(row).toMatchObject({ outcome: 'imported', physicalId: 'q' });
  expect(calls).toBeGreaterThanOrEqual(2);
});

it('sends each lookup once after five in a row stayed throttled', async () => {
  guardReadRetryDelays.sleep = async () => {};
  let calls = 0;
  const provider = {
    import: async () => {
      calls++;
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    },
  };
  const own = {
    hasProvider: () => true,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getProvider: () => provider,
    ccRouteUnavailableReason: () => undefined,
  } as unknown as ProviderRegistry;
  for (let i = 0; i < 8; i++) {
    expect((await run('AWS::SQS::Queue', {}, { override: 'q', registry: own })).outcome).toBe('failed');
  }
  expect(calls).toBe(5 * 5 + 3);
});

it('bounds the Cloud Control lookups on their own, though each SDK lookup before them answers', async () => {
  guardReadRetryDelays.sleep = async () => {};
  let calls = 0;
  const cloudControl = {
    import: async () => {
      calls++;
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    },
  };
  const own = {
    hasProvider: () => true,
    getProviderFor: () => ({ provider: cloudControl, provisionedBy: 'cc-api' }),
    getProvider: () => ({ import: async () => ({ physicalId: 'q', attributes: {} }) }),
    ccRouteUnavailableReason: () => undefined,
  } as unknown as ProviderRegistry;
  for (let i = 0; i < 8; i++) await run('AWS::SQS::Queue', {}, { registry: own });
  expect(calls).toBe(5 * 5 + 3);
});
