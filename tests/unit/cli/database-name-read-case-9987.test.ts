/**
 * go-to-k/cdkd#9987: AWS answers a database or cache name in lower case, so beside a template or a
 * record that spells it otherwise the name alone is no drift, no difference after an import and no
 * replacement. Another name, and any other value that differs in case, still is.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
const lookup = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/create-only-properties.js', async (original) => ({
  ...(await original<object>()),
  getCreateOnlyPropertyPaths: lookup,
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type { RevertDriftedOutcomeArgs, RevertTally } from '../../../src/cli/commands/drift/revert.js';
import { revertDriftedOutcome } from '../../../src/cli/commands/drift/revert-outcome.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { makeCanonicalizePropertiesFn } from '../../../src/provisioning/canonicalize-properties.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { LOWER_CASE_NAME_PROPERTIES } from '../../../src/provisioning/stored-name.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { deployOnce, type Bag } from '../deployment/_held-reference-harness.js';

const DECLARED = 'MyService-Db';
const STORED = 'myservice-db';
const OTHER = 'another-db';
const region = 'us-east-1';
const producerRegions = { regions: [region], complete: true };
const logger = new ConsoleLogger('error', false);
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const ROWS = Object.entries(LOWER_CASE_NAME_PROPERTIES).flatMap(([type, name]) => [
  { type, name, route: 'cc-api' as const },
  ...(registry.getProviderType(type) === 'sdk' ? [{ type, name, route: 'sdk' as const }] : []),
]);
type Row = (typeof ROWS)[number];

const tags = (value: string): Bag[] => [{ Key: 'team', Value: value }];

function record({ type, route }: Row, properties: Bag, observedProperties?: Bag): ResourceState {
  return {
    resourceType: type,
    physicalId: DECLARED,
    provisionedBy: route,
    properties,
    attributes: {},
    dependencies: [],
    ...(observedProperties && { observedProperties }),
  };
}

const realProvider = ({ type, route }: Row): ResourceProvider =>
  registry.getProviderFor({ resourceType: type, provisionedBy: route }).provider;

async function compare(row: Row, resource: ResourceState, aws: Bag): Promise<DriftOutcome> {
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws,
    provider: realProvider(row),
    logicalId: 'R',
    outcomes,
    logger,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve([]),
  });
  return outcomes[0]!;
}

async function revert(row: Row, resource: ResourceState, aws: Bag) {
  const outcome = await compare(row, resource, aws);
  if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
  const update = vi.fn(async (_i: string, physicalId: string, _t: string, _to: Bag, _from: Bag) => ({
    physicalId,
    wasReplaced: false,
  }));
  const real = realProvider(row);
  const provider = new Proxy(real, {
    get: (target, key): unknown => {
      if (key === 'update') return update;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const tally: RevertTally = {
    totalFailed: 0,
    totalSucceeded: 0,
    totalUnsupported: 0,
    totalUnresolvable: 0,
    totalSiblingRefused: 0,
    reverted: [],
  };
  await revertDriftedOutcome({
    sentByFailedUpdates: async () => new Map(),
    logger,
    tally,
    outcome,
    stackTypes: new Set([row.type]),
    report: {
      stackName: 'S',
      region,
      outcomes: [outcome],
      producerRegions,
      etag: 'etag',
      migrationPending: false,
      warnings: [],
      state: {
        version: 19,
        stackName: 'S',
        region,
        resources: { R: resource },
        outputs: {},
        lastModified: 0,
      },
    },
    scope: {
      registry: { getProviderFor: () => ({ provider, provisionedBy: row.route }) },
    } as unknown as RevertDriftedOutcomeArgs['scope'],
    revertSecretResolvers: new DriftSecretResolvers(region),
    revertProducerRegions: producerRegions,
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    writeOnlyResend: [],
    writeOnlyLookupFailed: false,
    createOnlyDrift: [],
    unsetKeys: undefined,
  });
  return update.mock.calls.map(([, , , to, from]) => ({ to, from }));
}

async function diff(row: Row, recorded: Bag, desired: Bag) {
  const changes = await new DiffCalculator().calculateDiff(
    { version: 19, stackName: 'S', region, resources: { R: record(row, recorded) }, outputs: {}, lastModified: 0 } as StackState,
    { Resources: { R: { Type: row.type, Properties: desired } } },
    undefined,
    makeCanonicalizePropertiesFn(registry)
  );
  const change = changes.get('R')!;
  return {
    changeType: change.changeType,
    replaces: change.propertyChanges?.filter((c) => c.requiresReplacement).map((c) => c.path) ?? [],
  };
}

beforeEach(() => {
  lookup.mockImplementation(async (type: string) => CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []);
});

describe('a name AWS answers in lower case', () => {
  it('is the property that identifies the type', () => {
    for (const [type, name] of Object.entries(LOWER_CASE_NAME_PROPERTIES)) {
      expect([type, PRIMARY_IDENTIFIER_SNAPSHOT.get(type)]).toEqual([type, [`/properties/${name}`]]);
    }
  });

  describe.each(ROWS)('$type through $route', (row) => {
    const { name } = row;
    const own = (spelled: string, tag = 'a'): Bag => ({ [name]: spelled, Tags: tags(tag) });

    it('is no drift beside the declared spelling; another name is', async () => {
      const aws = own(STORED);
      for (const baseline of [undefined, own(DECLARED), own(STORED)]) {
        const resource = record(row, own(DECLARED), baseline);
        expect((await compare(row, resource, aws)).kind).toBe('clean');
        const renamed = await compare(row, resource, own(OTHER));
        expect(renamed.kind === 'drifted' && renamed.changes.map((c) => c.path)).toEqual([name]);
        const other = await compare(row, resource, own(STORED, 'A'));
        expect(other.kind === 'drifted' && other.changes.map((c) => c.path.split('.')[0])).toEqual(['Tags']);
      }
    });

    it('is no difference from the template after an import; another name is', async () => {
      const imported = (observed: Bag) =>
        reconcileImportedProperties({
          logicalId: 'R',
          resource: record(row, own(DECLARED)),
          provider: realProvider(row),
          observed,
        });
      const same = await imported(own(STORED));
      expect([same.recorded, same.unrecorded]).toEqual([[], []]);
      const renamed = await imported(own(OTHER));
      expect([...renamed.recorded, ...renamed.unrecorded.map((u) => u.key)]).toEqual([name]);
    });

    it('is not sent as a rename by a revert of another drift', async () => {
      const sent = await revert(row, record(row, own(DECLARED), own(DECLARED)), own(STORED, 'b'));
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to['Tags']).toEqual(tags('a'));
      expect(sent[0]!.to[name]).toBe(sent[0]!.from[name]);
    });

    it.each([
      [DECLARED, STORED],
      [STORED, DECLARED],
    ])('plans nothing for a template that spells %s as %s; a rename replaces', async (was, now) => {
      expect(await diff(row, own(was), own(now))).toEqual({ changeType: 'NO_CHANGE', replaces: [] });
      expect((await diff(row, own(was), own(now, 'b'))).replaces).toEqual([]);
      expect(await diff(row, own(was), own(OTHER))).toEqual({ changeType: 'UPDATE', replaces: [name] });
    });

    it('replaces for a secret reference to another key, which differs only in case', async () => {
      const reference = (key: string) => own(`{{resolve:secretsmanager:names:SecretString:${key}}}`);
      expect((await diff(row, reference('Prod'), reference('prod'))).replaces).toEqual([name]);
    });

    it('goes out as recorded in an update of something else', async () => {
      const { sent, thrown, after } = await deployOnce({
        template: { Resources: { R: { Type: row.type, Properties: own(DECLARED, 'b') } } },
        resources: { R: record(row, own(STORED), own(STORED)) },
        provisionedBy: row.route,
      });
      expect(thrown).toBeUndefined();
      expect(sent).toEqual([{ op: 'update', id: 'R', props: own(STORED, 'b') }]);
      expect(after.resources['R']?.properties).toEqual(own(STORED, 'b'));
    });
  });
});
