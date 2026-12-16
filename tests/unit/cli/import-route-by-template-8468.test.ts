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
import { importOne } from '../../../src/cli/commands/import/import-one.js';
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

/** The deploy's resolved bag: a key resolving to `AWS::NoValue` is absent. */
function resolved(bag: Bag, conditions: Record<string, boolean>): Bag {
  const pick = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const v = value as Record<string, unknown>;
    if (v['Ref'] === 'AWS::NoValue') return undefined;
    const args = v['Fn::If'] as [string, unknown, unknown] | undefined;
    if (args !== undefined && Object.hasOwn(conditions, args[0])) {
      return pick(conditions[args[0]] ? args[1] : args[2]);
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(bag)
      .map(([key, value]) => [key, pick(value)] as const)
      .filter(([, value]) => value !== undefined)
  );
}

/** What a fresh deploy of the bag records, or the type's route when it refuses. */
function deployRoute(type: string, bag: Bag) {
  try {
    return registry.getProviderFor({ resourceType: type, properties: bag, quiet: true });
  } catch {
    return registry.getProviderFor({ resourceType: type, quiet: true });
  }
}

const run = (
  type: string,
  properties: Bag,
  extra: { override?: string; conditions?: Record<string, boolean> } = {}
): Promise<ImportRow> =>
  importOne({
    logicalId: 'R',
    resource: { Type: type, Properties: properties },
    stackName: 'S',
    region: 'us-east-1',
    providerRegistry: registry,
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
    expect(row.reason, label).not.toMatch(/could not read/);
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
  });

  it.each(SDK_TYPES)('%s', async (type) => {
    for (const { bag, conditions } of bagsOf(type)) {
      ccSend.mockClear();
      for (const stub of stubs.values()) stub.mockClear();
      await expectAsDeploy(type, bag, conditions);
    }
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
      Object.assign(new Error(`throttled reading ${secretName}`), { name: 'ThrottlingException' })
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

describe('a template no route can manage (#8468)', () => {
  it('keeps a nested stack with SDK-unwired keys unsupported, not failed', async () => {
    const row = await run('AWS::CloudFormation::Stack', {
      TemplateURL: 'https://example.com/t.json',
      TimeoutInMinutes: 5,
      NotificationARNs: ['arn:aws:sns:us-east-1:111111111111:t'],
    });
    expect(row.outcome).toBe('skipped-no-impl');
  });
});
