/**
 * go-to-k/cdkd#8484: a Cloud Control `NotUpdatable` refusal of a change cdkd's
 * own conditional rule keeps in place (an `AWS::EC2::Instance`
 * `DeleteOnTermination`-only `BlockDeviceMappings` change, which CloudFormation
 * applies in place) must not say CloudFormation replaces the resource, nor that
 * cdkd has no rule for the property.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: vi.fn() } }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import { notUpdatableRemedy } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';

const TYPE = 'AWS::EC2::Instance';
const mappings = (sdb: boolean, size = 1) => [
  { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, DeleteOnTermination: true } },
  { DeviceName: '/dev/sdb', Ebs: { VolumeSize: size, DeleteOnTermination: sdb } },
];

const remedy = (desired: Record<string, unknown>, changed: string[]): string =>
  notUpdatableRemedy({
    logicalId: 'Armed',
    resourceType: TYPE,
    stackName: 'S',
    changedProperties: new Set(changed),
    record: {
      physicalId: 'i-1',
      resourceType: TYPE,
      properties: { ImageId: 'ami-1', BlockDeviceMappings: mappings(true), UserData: 'a' },
    } as never,
    desiredProperties: { ImageId: 'ami-1', UserData: 'a', ...desired },
    updateReplacePolicy: undefined,
    nestedChild: false,
  });

describe('NotUpdatable remedy for a change cdkd keeps in place (go-to-k/cdkd#8484)', () => {
  it('a DeleteOnTermination-only change: cdkd's rule applies it in place', () => {
    const text = remedy({ BlockDeviceMappings: mappings(false) }, ['BlockDeviceMappings']);
    expect(text).toContain('which cdkd's replacement rule for it applies in place rather than replacing the resource, so cdkd did not replace it');
    expect(text).not.toContain('CloudFormation replaces');
    expect(text).not.toContain('no replacement rule');
    expect(text).toContain('To replace it in this deploy instead:');
    expect(text).toContain('--replace-resource Armed');
    expect(text).toContain('Cloud+Control+refuses+an+in-place+update');
  });

  it('a change the rule replaces for keeps the replacement wording', () => {
    const text = remedy({ BlockDeviceMappings: mappings(false, 2) }, ['BlockDeviceMappings']);
    expect(text).toContain('CloudFormation replaces the resource for such a change');
  });

  it('beside a property no conditional rule judges, the replacement wording stays', () => {
    const text = remedy({ BlockDeviceMappings: mappings(false), UserData: 'b' }, ['BlockDeviceMappings', 'UserData']);
    expect(text).toContain('CloudFormation replaces the resource for such a change');
  });
});
