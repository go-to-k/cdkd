import { readFileSync } from 'node:fs';
import { expect, it } from 'vite-plus/test';
import { sentUnshownDriftKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { savedListShowsWrite } from '../../../src/cli/commands/drift/saved-list-write.js';
import { refuseUnappliedMarkChanges } from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import { matchesPathPrefix, orderSignificantIdArrayPaths } from '../../../src/analyzer/drift-normalize.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { measuredUnorderedPaths, registryDriftUnorderedPaths } from '../../../src/provisioning/registry-unordered-paths.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { bagAt } from './unordered-path-bag.js';

const { realAws } = loadProviderRegistries();
const prefix = 'AWS::EC2::PrefixList';
const a = { Cidr: '10.10.0.0/16', Description: 'integ-a' };
const b = { Cidr: '10.20.0.0/16', Description: 'integ-b' };

function refused(
  resourceType: string,
  properties: Record<string, unknown>,
  observedProperties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
) {
  const key = Object.keys(properties)[0]!;
  const record: ResourceState = {
    physicalId: 'p', resourceType, properties, observedProperties,
    sentUnshownKeys: [key], provisionedBy: 'cc-api', ...extra,
  };
  return sentUnshownDriftKeys(record, {
    kind: 'drifted', logicalId: 'R', resourceType,
    changes: [{ path: key, stateValue: observedProperties[key], awsValue: [] }],
    awsProperties: { [key]: [] }, secrets: new Map(), maskedPaths: new Set<string>(),
    uncertifiedPaths: [], secretsIncomplete: false, notComparedCause: undefined,
  });
}

it('recovers the older prefix list record, including after an earlier refusal', async () => {
  const properties = { Entries: [a, b] };
  const observedProperties = { Entries: [b, a] };
  const before = { Entries: [b] };
  const record: ResourceState = {
    physicalId: 'pl-test', resourceType: prefix, provisionedBy: 'cc-api', properties, observedProperties,
  };
  const route = realAws.getProviderFor(record);
  await markUnappliedSentKeys({ warn: () => {} }, route, 'R', record,
    { ...record, properties: before, observedProperties: before }, observedProperties);
  expect(record.sentUnshownKeys).toBeUndefined();
  expect(calculateResourceDrift(observedProperties, before, { resourceType: prefix })).toHaveLength(1);
  const legacy: ResourceState = JSON.parse(
    readFileSync(new URL('../../fixtures/prefix-list-v0.388.6.json', import.meta.url), 'utf8')
  );
  expect(legacy).toEqual({ ...record, sentUnshownKeys: ['Entries'] });
  expect(refused(prefix, properties, observedProperties, legacy)).toEqual([]);
  expect(refused(prefix, properties, observedProperties, { ...legacy, unsettledProperties: ['Entries'] })).toEqual([]);
});

it('requires a full, comparable saved read of the list and its siblings', () => {
  const sent = { Entries: [a, b] };
  const read = { Entries: [b, a] };
  for (const extra of [
    { observedCaptureMissed: true as const }, { unreadKeysAtCapture: ['Entries'] },
    { unreadKeysAtCapture: ['Entries[Cidr=10.10.0.0/16]'] },
    { observedMaskedLeaves: [['Entries', 1, 'Description']] },
    { noEchoLeaves: [['Entries', 0, 'Description']] },
    { derivedSecretLeaves: [['Entries', 0, 'Description']] },
  ]) expect(refused(prefix, sent, read, extra)).toEqual(['Entries']);
  for (const text of ['***', '{{resolve:ssm:test}}']) {
    const item = { ...a, Description: text };
    expect(refused(prefix, { Entries: [item,b] }, { Entries: [b,item] })).toEqual(['Entries']);
  }
  const events = (values: string[], enabled = true) => ({ AutoRollbackConfiguration: { Events: values, Enabled: enabled } });
  const type = 'AWS::CodeDeploy::DeploymentGroup';
  expect(refused(type, events(['a','b']), events(['b','a'], false))).toEqual(['AutoRollbackConfiguration']);
  expect(refused(type, events(['a','[1]']), events(['[ 1 ]','a']))).toEqual(['AutoRollbackConfiguration']);
  expect(refused('AWS::Lambda::Function', { Layers: ['one','two'] }, { Layers: ['two','one'] })).toEqual(['Layers']);
});

it('consults the route used by the record when deciding whether to block a revert', async () => {
  const resourceType = 'AWS::CodeBuild::Project';
  const triggers = (...ApproverRoles: string[]) => ({ Triggers: { Webhook: true, PullRequestBuildPolicy: { ApproverRoles } } });
  for (const provisionedBy of ['sdk','cc-api'] as const) {
    const record: ResourceState = {
      physicalId: 'p', resourceType, provisionedBy, sentUnshownKeys: ['Triggers'],
      properties: triggers('ADMIN','WRITE'), observedProperties: triggers('WRITE','ADMIN'),
    };
    const awsProperties = triggers('WRITE');
    const changes = calculateResourceDrift(record.observedProperties!, awsProperties, { resourceType });
    expect(changes).toHaveLength(1);
    const outcome: DriftedOutcome = {
      kind: 'drifted', logicalId: 'R', resourceType, changes, awsProperties,
      secrets: new Map(), maskedPaths: new Set(), uncertifiedPaths: [], secretsIncomplete: false, notComparedCause: undefined,
    };
    const report: StackDriftReport = { stackName: 'S', region: 'us-east-1', outcomes: [outcome],
      etag: 'e', migrationPending: false, warnings: [], producerRegions: { regions: [], complete: true },
      state: { version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'S', resources: { R: record }, outputs: {}, lastModified: 0 } };
    const blocked = await refuseUnappliedMarkChanges([report], () => ({ registry: realAws }));
    expect(blocked.get(outcome)?.keys ?? []).toEqual(provisionedBy === 'sdk' ? [] : ['Triggers']);
  }
});

it('limits each SDK declaration to the named list', () => {
  let count = 0;
  for (const type of realAws.getRegisteredTypes()) {
    const provider = realAws.getProvider(type);
    for (const path of provider.getDriftUnorderedPaths?.(type) ?? []) {
      const leaf = path.replace(/\[\]$/, '');
      const ordered = matchesPathPrefix(leaf, orderSignificantIdArrayPaths(type));
      const segments = leaf.split('.');
      const at = (list: unknown[]) => bagAt(segments, list, new Set());
      const shows = (sent: unknown[], read: unknown[]) => savedListShowsWrite({
        resourceType: type, physicalId: 'p', provisionedBy: 'sdk',
        properties: at(sent), observedProperties: at(read),
      }, segments[0]!, provider);
      expect(shows([a,b], [b,a]), `${type} ${path}`).toBe(!ordered);
      expect(shows([{ Nested: [a,b] }], [{ Nested: [b,a] }]), `${type} ${path}`).toBe(false);
      count++;
    }
  }
  expect(count).toBeGreaterThan(20);
});

it('accepts only permutations at every registry and measured unordered path', () => {
  const types = new Set([...UNORDERED_PATHS_SNAPSHOT.keys(), ...Object.keys(measuredUnorderedPaths())]);
  let count = 0;
  for (const type of types) {
    const paths = registryDriftUnorderedPaths(type);
    const arrays = new Set(paths.map(path => path.slice(0, -2)));
    for (const path of arrays) {
      const at = (list: unknown[]) => bagAt(path.split('.'), list, arrays);
      const sent = at([a,b]);
      const key = Object.keys(sent)[0]!;
      const label = `${type} ${path}`;
      expect(refused(type, sent, at([b,a])), label).toEqual([]);
      for (const changed of [[b],[b,b],[b,{ ...a, Description: 'other' }]]) {
        expect(refused(type, sent, at(changed)), label).toEqual([key]);
      }
      // IAM and security groups also have a separate, set-based proof on the revert path.
      expect(savedListShowsWrite({ resourceType: type, physicalId: 'p', properties: sent,
        observedProperties: at([b,a,a]) }, key), label).toBe(false);
      count++;
    }
  }
  expect(count).toBeGreaterThan(1000);
});
