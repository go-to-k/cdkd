/** `cdkd import`, `cdkd scrub` and `drift --revert` store each replica of a global table under its Region. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';

const NOW = 'plain-secret-now-1';
const BEFORE = 'plain-secret-before-1';

const logger = vi.hoisted(() => {
  const one = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { ...one, getLevel: () => 'info', child: () => one };
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn(async () => ({ Account: '123456789012' })) },
    ssm: { send: vi.fn(async () => ({ Parameter: { Value: 'plain-secret-now-1', Type: 'SecureString' } })) },
  }),
}));

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';

const TYPE = 'AWS::DynamoDB::GlobalTable';
const KEY = '{{resolve:ssm-secure:/app/key}}';
type Bag = Record<string, unknown>;

const replica = (Region: string, key: string): Bag => ({
  ...{ Region, TableClass: 'STANDARD' },
  SSESpecification: { KMSMasterKeyId: key },
});
const tableOf = (Replicas: Bag[]): Bag => ({ TableName: 'gt', Replicas });
const stateOf = (properties: Bag, observedProperties?: Bag): StackState => ({
  ...{ version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'App', region: 'us-east-1' },
  resources: {
    Table: {
      ...{ physicalId: 'gt', resourceType: TYPE, properties, attributes: {}, dependencies: [] },
      ...(observedProperties && { observedProperties }),
    },
  },
  ...{ outputs: {}, lastModified: 0 },
});
const byRegion = (bag: Bag | undefined): Bag[] =>
  [...(bag!['Replicas'] as Bag[])].sort((a, b) => String(a['Region']).localeCompare(String(b['Region'])));

const EAST = 'us-east-1';
const WEST = 'eu-west-1';
beforeEach(() => vi.clearAllMocks());

describe.each([
  ['the first replica', [KEY, 'key-2'], [NOW, 'key-2']],
  ['the last replica', ['key-1', KEY], ['key-1', NOW]],
  ['both replicas', [KEY, KEY], [NOW, NOW]],
])('the key of %s by reference', (_which, declared, live) => {
  const template = tableOf([replica(EAST, declared[0]!), replica(WEST, declared[1]!)]);
  // AWS lists the replicas in an order of its own.
  const listed = (keys: string[]): Bag => tableOf([replica(WEST, keys[1]!), replica(EAST, keys[0]!)]);

  it.each([true, false])('import captures each replica as declared, record rebuilt: %s', async (isRebuilt) => {
    const state = stateOf(structuredClone(template));
    const provider = { readCurrentState: async () => listed(live) };
    await captureObservedForImportedResources(
      state,
      { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      logger as never,
      new ObservedBaselineRefusals(new Set<string>()),
      new Set(isRebuilt ? ['Table'] : []),
      'reconcile-with-aws'
    );
    const { observedProperties } = state.resources['Table']!;
    expect(byRegion(observedProperties)).toEqual(byRegion(template));
  });

  it.each([
    ['the value of today', NOW],
    ['the value before a rotation', BEFORE],
  ])('scrub puts the reference over %s', async (_value, stored) => {
    const kept = listed(live.map((key) => (key === NOW ? stored : key)));
    const saveState = vi.fn(async (..._args: unknown[]) => 'etag-2');
    await scrubStack(
      { stackName: 'App', template: { Resources: { Table: { Type: TYPE, Properties: template } } } } as never,
      EAST,
      {
        ...{ getState: async () => ({ state: stateOf(kept), etag: 'etag-1' }), saveState },
        ...{ purgeNoncurrentVersions: async () => undefined, listStacks: async () => [] },
      } as never,
      { acquireLockWithRetry: async () => undefined, releaseLock: async () => undefined, listRetiringExports: async () => [] } as never,
      { dryRun: false, logger } as never
    );
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState;
    expect(byRegion(saved.resources['Table']!.properties)).toEqual(byRegion(template));
  });
});
