import { expect, it } from 'vite-plus/test';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';
import type { StackDriftReport, DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { deletedReferenceRefusals } from '../../../src/cli/commands/drift/revert-deleted-refs.js';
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

it('only a distinct owner can excuse a deleted identity across the reports and their writer snapshots', async () => {
  let checked = 0;
  for (const at of [region, 'us-west-2']) {
    for (const placement of ['same', 'other', 'writer']) {
      for (const source of ['input', 'accepted', 'output', 'own', 'physical', 'stackId']) {
        const copy = {
          ...role('copy'),
          ...(source === 'output' || source === 'stackId' ? { resourceType: 'AWS::CloudFormation::Stack' } : {}),
          attributes: source === 'output' ? { 'Outputs.Exp': arn } : { Links: [{ Role: arn }] },
          properties: source === 'input' || source === 'physical' ? { Target: [arn] } : {},
          observedProperties: source === 'accepted' ? { Target: [arn] } : {},
          physicalId: source === 'physical' ? arn : 'copy',
        };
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
        expect(refused.has(change), [at, placement, source].join('/')).toBe(['input', 'accepted', 'output'].includes(source));
        checked++;
      }
    }
  }
  expect(checked).toBe(36);
});
