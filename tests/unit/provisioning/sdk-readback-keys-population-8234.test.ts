/**
 * go-to-k/cdkd#8234: the SDK route of go-to-k/cdkd#8224's mechanism. An SDK
 * provider's `readCurrentState` leaves an unset property out of the drift
 * baseline too, so each provider DECLARES the keys its read reports whenever
 * set (`getDriftReadbackKeys`), the capture lists the declared keys the read
 * lacked, and drift compares one AWS later reports set.
 *
 * Generated over every SDK provider the registry holds (no hand list a new
 * provider can miss):
 *
 * - every registered type whose provider has `readCurrentState` answers
 *   `getDriftReadbackKeys` with a list (`[]` allowed);
 * - every declared key is a settable top-level property of the type's
 *   registry schema (not read-only, not write-only unless a
 *   `WRITE_ONLY_READ_BACK` row shows the SDK read returns it), when the
 *   snapshot carries the type;
 * - through the real capture helper and the real comparison with that
 *   provider, each declared key captured absent and set out of band is
 *   reported unless one of drift's named rules owns it; read back empty it is
 *   not; a key the provider does not declare is not.
 */
import { describe, it, expect, beforeAll } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { undeclaredUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { driftAbsentMeansDefaultKeys } from '../../../src/cli/commands/drift/revert-payload.js';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import {
  siblingWrittenKeys,
  stampCcUnsetKeysAtCapture,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import {
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SENTINEL = 'cdkd-8234-set-out-of-band';

/** Types whose `canonicalizeDriftPair` reads AWS, compared without it offline. */
const AWS_READING_CANONICALIZERS: readonly string[] = ['AWS::DynamoDB::GlobalTable'];

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

/** Every registered type whose SDK provider reads AWS back, with its provider. */
const READERS: Array<[string, ResourceProvider]> = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk')
  .map((type): [string, ResourceProvider] => [type, registry.getProvider(type)])
  .filter(([, provider]) => typeof provider.readCurrentState === 'function')
  .sort(([a], [b]) => a.localeCompare(b));

/**
 * Schema write-only top-level keys an SDK provider's read reports anyway (the
 * service's describe call returns the block; only Cloud Control's model hides
 * it). Each row names the test proving its provider's read returns the key, and
 * must still be declared (checked below), so a stale row fails.
 */
const WRITE_ONLY_READ_BACK: ReadonlyMap<string, readonly string[]> = new Map([
  // go-to-k/cdkd#8458: tests/unit/provisioning/firehose-snowflake-readback-8458.test.ts;
  // go-to-k/cdkd#8448 (the other six): tests/unit/cli/drift-firehose-readback-keys-8448.test.ts.
  [
    'AWS::KinesisFirehose::DeliveryStream',
    [
      'SnowflakeDestinationConfiguration',
      'AmazonOpenSearchServerlessDestinationConfiguration',
      'AmazonopensearchserviceDestinationConfiguration',
      'ElasticsearchDestinationConfiguration',
      'IcebergDestinationConfiguration',
      'KinesisStreamSourceConfiguration',
      'MSKSourceConfiguration',
    ],
  ],
  // go-to-k/cdkd#8448: tests/unit/cli/drift-write-only-readback-keys-8448.test.ts.
  ['AWS::ECS::Cluster', ['ServiceConnectDefaults']],
  ['AWS::KMS::Key', ['RotationPeriodInDays']],
  ['AWS::ApiGatewayV2::Route', ['RequestParameters']],
  ['AWS::Logs::DeliveryDestination', ['DeliveryDestinationPolicy']],
  // go-to-k/cdkd#8527: tests/unit/cli/drift-microvm-image-8510.test.ts.
  [
    'AWS::Lambda::MicrovmImage',
    ['Description', 'AdditionalOsCapabilities', 'Hooks', 'EnvironmentVariables', 'KmsKeyIdentifier'],
  ],
  // go-to-k/cdkd#8545: tests/unit/cli/drift-ecs-service-undeclared-8545.test.ts.
  ['AWS::ECS::Service', ['ServiceConnectConfiguration', 'VolumeConfigurations']],
  // go-to-k/cdkd#9286: tests/unit/cli/drift-readback-gaps-9286.test.ts.
  ['AWS::Cognito::UserPool', ['EnabledMfas']],
  ['AWS::Pipes::Pipe', ['SourceParameters', 'TargetParameters']],
  ['AWS::SSM::Parameter', ['Policies']],
]);

describe('write-only keys an SDK read returns (#8458)', () => {
  it.each([...WRITE_ONLY_READ_BACK])('%s declares each row', (type, keys) => {
    const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type);
    const provider = READERS.find(([t]) => t === type)?.[1];
    expect(provider, `${type}: no SDK reader`).toBeDefined();
    for (const key of keys) {
      expect(writeOnly.has(key), `${type}.${key} is no longer write-only: drop the row`).toBe(true);
      expect(declared(provider!, type)).toContain(key);
    }
  });
});

function topLevel(snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) {
  return new Set((snapshot.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
}

function declared(provider: ResourceProvider, type: string): readonly string[] {
  return provider.getDriftReadbackKeys!(type);
}

describe('a capture only withholds declared keys (#8527)', () => {
  it.each(READERS)('%s', (type, provider) => {
    if (typeof provider.getDriftReadbackKeys !== 'function') return;
    const all = declared(provider, type);
    for (const observed of [{}, { Name: 'x' }]) {
      const listed = provider.getDriftReadbackKeys(type, observed);
      expect(listed.filter((key) => !all.includes(key))).toEqual([]);
    }
  });
});

describe('the population (#8234)', () => {
  it('covers every SDK provider with a read-back', () => {
    // A literal floor, so an emptied registry cannot pass every case vacuously.
    expect(READERS.length).toBeGreaterThanOrEqual(150);
  });
});

describe('every SDK provider declares its read-back keys (#8234)', () => {
  it.each(READERS)('%s', (type, provider) => {
    expect(typeof provider.getDriftReadbackKeys, `${type}: implement getDriftReadbackKeys`).toBe(
      'function'
    );
    const keys = declared(provider, type);
    expect(Array.isArray(keys)).toBe(true);
    const schema = TOP_LEVEL_PROPERTIES.get(type);
    if (schema === undefined) return;
    const readOnly = topLevel(READ_ONLY_PATHS_SNAPSHOT, type);
    const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type);
    const readBack = WRITE_ONLY_READ_BACK.get(type) ?? [];
    const notSettable = keys.filter(
      (key) =>
        !schema.includes(key) ||
        readOnly.has(key) ||
        (writeOnly.has(key) && !readBack.includes(key))
    );
    expect(notSettable, `${type}: declared keys that are not settable schema properties`).toEqual(
      []
    );
  });
});

describe('a declared key unset at capture and set out of band is drift on the SDK route (#8234)', () => {
  const declaring = READERS.filter(
    ([type, provider]) =>
      typeof provider.getDriftReadbackKeys === 'function' && declared(provider, type).length > 0
  );

  beforeAll(() => {
    expect(declaring.length).toBeGreaterThanOrEqual(1);
  });

  it.each(declaring)('%s', async (type, provider) => {
    const exempt = new Set([
      ...undeclaredUncomparedDriftKeys(type, {}),
      ...(siblingWrittenKeys().get(type) ?? []),
      ...undeclaredGrantDriftKeys(type, {}),
      // go-to-k/cdkd#5399: compared on their absence by their own rule.
      ...driftAbsentMeansDefaultKeys(provider, type, {}),
    ]);
    // The captured read: empty, unless the provider withholds keys from an
    // empty read (one that could not have seen them, go-to-k/cdkd#8527); then
    // the smallest one that lists every declared key: one required member,
    // which every full read returns, or the keys AWS fills in after the create
    // (go-to-k/cdkd#9351).
    const all = [...new Set(declared(provider, type))].sort();
    const listsAll = (observed: Record<string, unknown>) =>
      [...new Set(provider.getDriftReadbackKeys!(type, observed))].sort().join() === all.join();
    const fromEmpty = provider.getDriftReadbackKeys!(type, {});
    const candidates: Array<Record<string, unknown>> = [
      {},
      ...(TOP_LEVEL_REQUIRED.get(type) ?? []).map((key) => ({ [key]: `${SENTINEL}-required` })),
      Object.fromEntries(
        all.filter((key) => !fromEmpty.includes(key)).map((key) => [key, `${SENTINEL}-late`])
      ),
    ];
    const observed = candidates.find(listsAll);
    expect(observed, `${type}: no captured read lists every declared key`).toBeDefined();
    const record: ResourceState = {
      physicalId: 'id-8234',
      resourceType: type,
      properties: {},
      observedProperties: observed!,
      provisionedBy: 'sdk',
    };
    stampCcUnsetKeysAtCapture(record, provider);
    const listed = all.filter((key) => !Object.hasOwn(observed!, key));
    // Never shrinks silently: only a key the captured read holds is left out.
    expect(listed.length).toBe(all.length - Object.keys(observed!).filter((k) => all.includes(k)).length);
    expect(record.ccUnsetKeysAtCapture).toEqual(listed);
    // A provider whose pair canonicalizer reads AWS (GlobalTable's replica
    // reads) cannot run offline: it is compared without that one hook, and
    // only the types named here may need it, so a new throw fails loudly.
    let threw = false;
    const compare = async (changed: Record<string, unknown>): Promise<string[]> => {
      const aws = { ...observed!, ...changed };
      const run = (p: ResourceProvider) =>
        computeDriftChanges({
          resource: record,
          logicalId: 'R',
          provider: p,
          comparisonBaseline: record.observedProperties!,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        });
      try {
        return (await run(provider)).map((c) => c.path);
      } catch (err) {
        threw = true;
        expect(AWS_READING_CANONICALIZERS, `${type}: ${String(err)}`).toContain(type);
        // Only the offline client's missing region, never a canonicalizer bug.
        expect(String(err)).toMatch(/Region is missing/);
        const offline = Object.create(provider, { canonicalizeDriftPair: { value: undefined } });
        return (await run(offline as ResourceProvider)).map((c) => c.path);
      }
    };
    const missed: string[] = [];
    for (const key of listed) {
      if (exempt.has(key)) continue;
      const paths = await compare({ [key]: SENTINEL });
      if (!paths.includes(key)) missed.push(key);
      expect(await compare({ [key]: [] }), `${type}.${key} read back empty`).toEqual([]);
    }
    // A key the provider does NOT declare is never compared on its absence
    // (one the captured read holds is compared as recorded).
    const undeclared = (TOP_LEVEL_PROPERTIES.get(type) ?? []).filter(
      (key) =>
        !declared(provider, type).includes(key) && !exempt.has(key) && !Object.hasOwn(observed!, key)
    );
    for (const key of undeclared) {
      expect(await compare({ [key]: SENTINEL }), `${type}.${key} undeclared`).not.toContain(key);
    }
    if (AWS_READING_CANONICALIZERS.includes(type)) expect(threw).toBe(true);
    expect(missed).toEqual([]);
  });
});

describe('a key the provider does not declare is never compared on its absence (#8234)', () => {
  it.each(READERS)('%s', async (type, provider) => {
    const keys = declared(provider, type);
    const exempt = new Set([
      ...undeclaredUncomparedDriftKeys(type, {}),
      ...(siblingWrittenKeys().get(type) ?? []),
      ...undeclaredGrantDriftKeys(type, {}),
      ...driftAbsentMeansDefaultKeys(provider, type, {}),
    ]);
    const record: ResourceState = {
      physicalId: 'id-8234',
      resourceType: type,
      properties: {},
      observedProperties: {},
      provisionedBy: 'sdk',
      // A list naming EVERY schema key, as a stale or foreign stamp might.
      ccUnsetKeysAtCapture: [...(TOP_LEVEL_PROPERTIES.get(type) ?? [])],
    };
    for (const key of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
      if (keys.includes(key) || exempt.has(key)) continue;
      const offline = AWS_READING_CANONICALIZERS.includes(type)
        ? (Object.create(provider, { canonicalizeDriftPair: { value: undefined } }) as ResourceProvider)
        : provider;
      const changes = await computeDriftChanges({
        resource: record,
        logicalId: 'R',
        provider: offline,
        comparisonBaseline: {},
        aws: { [key]: SENTINEL },
        resolvePrincipalUniqueId: async () => undefined,
      });
      expect(changes.map((c) => c.path), `${type}.${key}`).not.toContain(key);
    }
  });
});

describe('keys a sibling type writes after the parent capture stay quiet (#8234)', () => {
  it.each([
    ['AWS::EC2::Subnet', 'Ipv6CidrBlock', '2600:1f18::/64'],
    ['AWS::EC2::VPC', 'VpcEncryptionControl', { Mode: 'enforce' }],
  ] as const)('%s.%s', async (type, key, value) => {
    expect(siblingWrittenKeys().get(type)?.has(key)).toBe(true);
    const provider = registry.getProvider(type);
    const record: ResourceState = {
      physicalId: 'id-8234',
      resourceType: type,
      properties: {},
      observedProperties: {},
      provisionedBy: 'sdk',
      ccUnsetKeysAtCapture: [key],
    };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: {},
      aws: { [key]: value },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).not.toContain(key);
  });
});

