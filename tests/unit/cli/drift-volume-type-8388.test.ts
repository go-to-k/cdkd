import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const type = 'AWS::EC2::Volume';
const gp2 = { VolumeType: 'gp2', Size: 1, Iops: 100 };
const gp3 = { VolumeType: 'gp3', Size: 1, Iops: 3000, Throughput: 125 };
const change = { path: 'VolumeType', stateValue: 'gp2', awsValue: 'gp3' };
const throughput = { path: 'Throughput', stateValue: undefined, awsValue: 125 };

describe('Cloud Control drift revert of a gp2 volume changed to gp3 (#8388)', () => {
  it.each([125, 300])('restores the captured type, displacing Throughput=%i', async (value) => {
    const aws = { ...gp3, Throughput: value };
    const resource: ResourceState = {
      physicalId: 'vol-1',
      resourceType: type,
      provisionedBy: 'cc-api',
      properties: { Size: 1 },
      observedProperties: gp2,
    };
    stampCcUnsetKeysAtCapture(resource);
    const changes = await computeDriftChanges({
      resource,
      logicalId: 'Volume',
      provider: new CloudControlProvider(),
      comparisonBaseline: gp2,
      aws,
      readOnlyPathsLookup: Promise.resolve([]),
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path).sort()).toEqual(['Iops', 'Throughput', 'VolumeType']);
    const split = unsetKeyRevertSplit(type, resource, changes, aws);
    expect(split).toEqual({ reset: ['Throughput'], refused: [] });
    expect(
      buildRevertNewProperties(changes, gp2, aws, { absentMeansDefault: split.reset })
    ).toEqual(gp2);
    expect(aws.Throughput).toBe(value);
  });

  const record = {
    observedProperties: gp2,
    properties: { VolumeType: 'gp2' },
    ccUnsetKeysAtCapture: ['Throughput'],
  };
  const both = [change, throughput];
  it('requires a reported type change from live gp3 to observed gp2', () => {
    const refused = { reset: [], refused: ['Throughput'] };
    expect(unsetKeyRevertSplit('AWS::Other::Type', record, both, gp3)).toEqual(refused);
    expect(unsetKeyRevertSplit(type, record, [throughput], gp3)).toEqual(refused);
    expect(unsetKeyRevertSplit(type, record, both, { ...gp3, VolumeType: 'gp2' })).toEqual(refused);
    for (const observedProperties of [{}, { VolumeType: 'gp3' }, { VolumeType: 'unknown' }]) {
      expect(unsetKeyRevertSplit(type, { ...record, observedProperties }, both, gp3)).toEqual(
        refused
      );
    }
    expect(
      unsetKeyRevertSplit(type, { ...record, observedMaskedLeaves: [['VolumeType']] }, both, gp3)
    ).toEqual(refused);
    expect(
      unsetKeyRevertSplit(type, record, both, gp3, {
        ccRead: false,
        provider: { getDriftReadbackKeys: () => ['Throughput'] },
      })
    ).toEqual(refused);
  });

  it('keeps unrelated unset keys refused even in the same update', () => {
    const split = unsetKeyRevertSplit(
      type,
      { ...record, ccUnsetKeysAtCapture: ['Throughput', 'Other'] },
      [...both, { path: 'Other', stateValue: undefined, awsValue: 'x' }],
      { ...gp3, Other: 'x' }
    );
    expect(split).toEqual({ reset: ['Throughput'], refused: ['Other'] });
  });
});
