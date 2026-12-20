/**
 * go-to-k/cdkd#8739: a Cloud Control `NotUpdatable` refusal of a patch that
 * also re-sent keys the template left unchanged must not say CloudFormation
 * replaces the resource: the handler may have refused a re-sent key (an
 * ElastiCache replication group's `NumNodeGroups`) where CloudFormation applies
 * the change in place.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const mockCloudFormationSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import {
  clearCreateOnlyPropertiesCache,
  getCreateOnlyPropertyPaths,
} from '../../../src/provisioning/create-only-properties.js';
import { notUpdatableRemedy } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';

const TYPE = 'AWS::ElastiCache::ReplicationGroup';

const remedy = (touched: string[] | undefined, changed = ['ReplicasPerNodeGroup']): string =>
  notUpdatableRemedy({
    logicalId: 'RgB',
    resourceType: TYPE,
    stackName: 'S',
    changedProperties: new Set(changed),
    touchedKeys: touched === undefined ? undefined : new Set(touched),
    record: {
      physicalId: 'rg-1',
      resourceType: TYPE,
      properties: { NumNodeGroups: 1, ReplicasPerNodeGroup: 2 },
    } as never,
    desiredProperties: { NumNodeGroups: 1 },
    updateReplacePolicy: undefined,
    nestedChild: false,
  });

describe('NotUpdatable remedy beside re-sent unchanged keys (go-to-k/cdkd#8739)', () => {
  it('names the re-sent keys and does not claim CloudFormation replaces', () => {
    const text = remedy(['EngineVersion', 'NumNodeGroups', 'ReplicasPerNodeGroup']);
    expect(text).toContain('which changes ReplicasPerNodeGroup');
    expect(text).toContain('The patch also re-sent EngineVersion, NumNodeGroups unchanged');
    expect(text).not.toContain('CloudFormation replaces the resource for such a change');
    expect(text).not.toContain('as CloudFormation does');
    expect(text).toContain('If CloudFormation replaces the resource for this change');
    expect(text).toContain('--replace-resource RgB');
    expect(text).toContain('Re-sent+unchanged%3A+EngineVersion%2C+NumNodeGroups');
  });

  it.each([[undefined], [[]], [['ReplicasPerNodeGroup']]])(
    'keeps the replacement wording when the patch touched only the change (%j)',
    (touched) => {
      const text = remedy(touched);
      expect(text).toContain('CloudFormation replaces the resource for such a change');
      expect(text).not.toContain('re-sent');
    }
  );

  it('ignores a touched key that is not write-only, or that the provider was told changed', () => {
    // AutomaticFailoverEnabled is readable (an injected op, never a #809 re-add);
    // NumNodeGroups here is a forced key the provider counted as changed.
    const text = notUpdatableRemedy({
      logicalId: 'RgB',
      resourceType: TYPE,
      stackName: 'S',
      changedProperties: new Set(['ReplicasPerNodeGroup']),
      touchedKeys: new Set(['AutomaticFailoverEnabled', 'NumNodeGroups', 'ReplicasPerNodeGroup']),
      providerChanged: new Set(['ReplicasPerNodeGroup', 'NumNodeGroups']),
      record: { physicalId: 'rg-1', resourceType: TYPE, properties: {} } as never,
      updateReplacePolicy: undefined,
      nestedChild: false,
    });
    expect(text).not.toContain('re-sent');
    expect(text).toContain('CloudFormation replaces the resource for such a change');
  });

  it('keeps the failed-lookup hint beside re-sent keys (#8007)', async () => {
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockRejectedValueOnce(new Error('Rate exceeded'));
    await getCreateOnlyPropertyPaths(TYPE);
    const text = remedy(['NumNodeGroups', 'ReplicasPerNodeGroup']);
    expect(text).toContain('The patch also re-sent NumNodeGroups unchanged');
    expect(text).toContain('Re-run once DescribeType succeeds');
    clearCreateOnlyPropertiesCache();
  });
});
