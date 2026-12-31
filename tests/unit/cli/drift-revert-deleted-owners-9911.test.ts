import { expect, it } from 'vite-plus/test';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';
import type { StackDriftReport, DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { deletedReferenceRefusals, deletedResourceIds } from '../../../src/cli/commands/drift/revert-deleted-refs.js';
import type { ResourceState } from '../../../src/types/state.js';

const region = 'us-east-1';
const arn = 'arn:aws:iam::example:role/orders';
const role = (physicalId: string): ResourceState => ({
  resourceType: 'AWS::IAM::Role', physicalId, properties: { RoleName: physicalId },
});
const gone = { ...role('orders'), attributes: { Arn: arn } };
const deleted = { kind: 'deleted', logicalId: 'Target', resourceType: gone.resourceType };

function report(stackName: string, resources: Record<string, ResourceState>, outcomes: unknown[], at = region) {
  return { stackName, region: at, state: { stackName, region: at, resources }, outcomes } as unknown as StackDriftReport;
}

it('distinguishes a recorded role ID from a string copied by another resource', () => {
  const id = 'AROAEXAMPLE';
  for (const key of ['RoleId', 'Value']) {
    const source = report('Source', {
      Target: { ...gone, attributes: { RoleId: id } },
      Other: { ...role('other'), attributes: { [key]: id } },
    }, [deleted]);
    expect(deletedResourceIds([source]).flatMap(row => row.ids)).toEqual(key === 'RoleId' ? [] : [id]);
  }
});

it('only a distinct owner can excuse a deleted identity across the reports and their writer snapshots', async () => {
  let checked = 0;
  for (const at of [region, 'us-west-2']) {
    for (const placement of ['same', 'other', 'writer']) {
      const cases: [string, Partial<ResourceState>, boolean][] = [
        ['declared', { attributes: { Arn: arn }, properties: { Target: [arn] } }, true],
        ['accepted', { attributes: { Arn: arn }, observedProperties: { Target: [arn] } }, true],
        ['output', { resourceType: 'AWS::CloudFormation::Stack', attributes: { 'Outputs.Exp': arn } }, true],
        ['forwarded', { attributes: { Links: [{ Role: arn }] } }, true],
        ['topic', { resourceType: 'AWS::CloudTrail::Trail', attributes: { SnsTopicArn: arn } }, true],
        ['handler', { resourceType: 'Custom::Lookup', attributes: { Arn: arn } }, true],
        ['data', { resourceType: 'AWS::CloudFormation::CustomResource', attributes: { Arn: arn } }, true],
        ['nested', { attributes: { Arn: [arn] } }, true],
        ['own', { attributes: { Arn: arn } }, false],
        ['qualified', { attributes: { RoleArn: arn } }, false],
        ['physical', { physicalId: arn, properties: { Target: [arn] } }, false],
      ];
      for (const [source, fields, refuse] of cases) {
        const copy = { ...role('copy'), attributes: {}, ...fields };
        const reader = {
          ...role('reader'),
          properties: { Target: 'role=' + arn },
        };
        const change = {
          logicalId: 'Reader', resourceType: reader.resourceType, kind: 'drifted',
          changes: [{ path: 'Target' }], awsProperties: { Target: 'manual' },
        } as unknown as DriftedOutcome;
        const origin = report('Source', { Target: gone, Reader: reader }, [deleted, change]);
        const observer = report('Observer', { Parent: role('observer') }, [], at);
        const third = report('Third', { Copy: copy }, [], at);
        if (placement === 'same') origin.state.resources['Copy'] = copy;
        const loaded = [origin, ...(placement === 'writer' ? [third] : [])];
        const load = createCrossStackWriterLoader({
          getState: async name => ({ state: name === 'Source' ? origin.state : third.state, etag: 'test' }),
        }, loaded);
        observer.crossStackWriters = await load(observer.stackName, at, observer.state);
        expect(Object.values(observer.crossStackWriters.siblings)).toContainEqual(gone);
        if (placement === 'writer') expect(Object.values(observer.crossStackWriters.siblings)).toContainEqual(copy);
        const reports = [observer, origin, ...(placement === 'other' ? [third] : [])];
        const refused = deletedReferenceRefusals(reports, () => [], () => false);
        expect(refused.has(change), [at, placement, source].join('/')).toBe(refuse);
        checked++;
      }
    }
  }
  expect(checked).toBe(66);
});
