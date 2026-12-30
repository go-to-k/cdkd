import fc from 'fast-check';
import { expect, it } from 'vite-plus/test';
import { crossStackReadsForPartialSave } from '../../../src/deployment/deploy-engine.js';
import { priorReadsForNoChange } from '../../../src/deployment/deploy-engine/deploy-flow/no-change.js';
import { scanActiveConsumers, refuseDestroyOfImportedProducer } from '../../../src/state/active-import-consumers.js';
import type { EmptyConsumerReader } from '../../../src/state/empty-consumer-record.js';
import { removeMovedRecords } from '../../../src/state/logical-id-rename.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
import { StackHasActiveImportsError } from '../../../src/utils/error-handler.js';

const region = 'us-east-1';
const stackName = 'Consumer';
const entry = (exportName: string) => ({ exportName, sourceStack: 'Producer', sourceRegion: region });
const normalize = (name: string) => name;
const base: StackState = {
  stackInstanceId: '9b3d701b-fa04-4f10-b1c9-67a44aab3907',
  stackName, region, version: STATE_SCHEMA_VERSION_CURRENT, lastModified: 1, outputs: {},
  resources: { P: { resourceType: 'AWS::SSM::Parameter', physicalId: 'p', properties: {} } },
};
const literal = { Resources: { P: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'v' } } } };

it.each([true, false])('keeps the only import record after moving one of two resources (legacy: %s)', (legacy) => {
  const source: StackState = {
    ...base,
    imports: [entry('Moved')],
    resources: { ...base.resources, M: { ...base.resources.P!, physicalId: 'm' } },
  };
  if (legacy) delete source.stackInstanceId;
  const after = removeMovedRecords(source, [{ from: 'M', to: 'Moved' }]);
  expect(Object.keys(after.resources)).toEqual(['P']);
  expect(priorReadsForNoChange(after, literal, region, [], normalize).imports).toEqual(source.imports);
});

// ScanMatchesReads in CdkdImportDestroyRace.tla, with multiple names per producer.
it('the producer scan sees every live or uncertain import and no proven removals', async () => {
  const subset = fc.subarray(['First', 'Second', 'Third', 'Fourth']);
  await fc.assert(fc.asyncProperty(subset, subset, subset, fc.boolean(), fc.boolean(),
    async (old, read, named, uncertain, complete) => {
      const previous = { ...base, imports: old.map(entry) };
      const recorded = read.map(entry);
      const template: CloudFormationTemplate = {
        ...literal,
        Outputs: Object.fromEntries([
          ...named.map((name) => [name, { Value: { 'Fn::ImportValue': name } }]),
          ...(uncertain ? [['Unknown', { Value: { 'Fn::ImportValue': { Ref: 'Dynamic' } } }]] : []),
        ]),
      };
      const prior = complete ? priorReadsForNoChange(previous, template, region, recorded, normalize) : previous;
      const state = { ...base, ...crossStackReadsForPartialSave(prior, recorded, [], normalize) };
      const expected = new Set([...read, ...old.filter((name) => !complete || uncertain || named.includes(name))]);
      const ctx = { baseRegion: region, stateBackend: {
        listStacks: async () => [{ stackName, region }],
        getState: async () => ({ state, etag: 'etag' }),
      } as unknown as EmptyConsumerReader };
      const consumers = await scanActiveConsumers('Producer', region, ctx, () => { throw new Error('unreadable'); });
      expect(consumers.map((c) => c.exportName).sort()).toEqual([...expected].sort());
      const destroy = refuseDestroyOfImportedProducer('Producer', region, ctx);
      if (expected.size) await expect(destroy).rejects.toBeInstanceOf(StackHasActiveImportsError);
      else await expect(destroy).resolves.toBeUndefined();
      expect(previous.imports).toEqual(old.map(entry));
    }));
});

it('preserves ambiguous names, foreign provenance and reads not covered by the template', () => {
  const foreign = { ...entry('Foreign'), sourceRegion: 'us-west-2' };
  const held = [foreign, entry('exp-***'), entry('{{resolve:ssm:export}}')];
  const state = { ...base, imports: [...held, entry('Old')] };
  expect(priorReadsForNoChange(state, literal, region, [], normalize).imports).toEqual(held);
  const protectedStates: StackState[] = [
    { ...state, parentStack: 'Parent' },
    { ...state, orphans: [{ logicalId: 'Old', orphanedAt: 1, state: base.resources.P! }] },
    { ...state, supersededResources: [{ logicalId: 'P', supersededAt: 1, state: base.resources.P! }] },
    { ...state, pendingMovesOut: [{ from: 'P', toStack: 'Other', toRegion: region, to: 'P', startedAt: 1 }] },
    { ...state, resources: {} },
    { ...state, resources: { Child: { physicalId: 'child', resourceType: 'AWS::CloudFormation::Stack', properties: {} } } },
  ];
  for (const prior of protectedStates) {
    expect(priorReadsForNoChange(prior, literal, region, [], normalize)).toBe(prior);
  }
  const nested = { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } };
  expect(priorReadsForNoChange(state, nested, region, [], normalize)).toBe(state);
});

it('leaves an ordinary redeploy on the fast path and checks skipped reads in the raw template', () => {
  const state = { ...base, imports: [entry('Old')] };
  const unread = { get Resources(): never { throw new Error('unexpected template scan'); } };
  expect(priorReadsForNoChange(state, unread, region, state.imports, normalize)).toBe(state);
  const skipped = {
    Resources: {
      P: { Type: 'AWS::SSM::Parameter', Condition: 'Enabled',
        Properties: { Value: { 'Fn::ImportValue': { 'Fn::Join': ['', ['O', 'ld']] } } } },
    },
  };
  expect(priorReadsForNoChange(state, skipped, region, [], normalize)).toBe(state);
});
