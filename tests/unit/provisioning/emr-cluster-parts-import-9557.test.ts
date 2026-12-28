import { EMRClient, InvalidRequestException } from '@aws-sdk/client-emr';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';

const CLUSTER = 'j-CLUSTER1';

describe.each([
  {
    type: 'AWS::EMR::InstanceFleetConfig',
    provider: () => new EMRInstanceFleetConfigProvider(),
    cluster: 'ClusterId',
    list: 'InstanceFleets',
    attribute: 'InstanceFleetId',
  },
  {
    type: 'AWS::EMR::InstanceGroupConfig',
    provider: () => new EMRInstanceGroupConfigProvider(),
    cluster: 'JobFlowId',
    list: 'InstanceGroups',
    attribute: 'InstanceGroupId',
  },
])('import of $type', ({ type, provider, cluster, list, attribute }) => {
  const send = vi.spyOn(EMRClient.prototype, 'send');
  const importPart = (properties: Record<string, unknown>, knownPhysicalId?: string) =>
    provider().import({
      logicalId: 'Part',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties,
      ...(knownPhysicalId !== undefined && { knownPhysicalId }),
    });
  const answer = (...parts: { Id: string; Status?: { State: string } }[]) =>
    send.mockResolvedValueOnce({ [list]: parts } as never);
  afterEach(() => send.mockReset());

  it('records what create records', async () => {
    answer({ Id: 'other' }, { Id: 'part', Status: { State: 'RUNNING' } });
    expect(await importPart({ [cluster]: CLUSTER }, 'part')).toEqual({
      physicalId: 'part',
      attributes: { Id: 'part', [attribute]: 'part' },
    });
    expect(send.mock.calls[0]![0].input).toEqual({ ClusterId: CLUSTER });
  });

  it('declines one the cluster does not hold, or that has ended', async () => {
    answer({ Id: 'other' });
    expect(await importPart({ [cluster]: CLUSTER }, 'part')).toBeNull();
    answer({ Id: 'part', Status: { State: 'TERMINATED' } });
    expect(await importPart({ [cluster]: CLUSTER }, 'part')).toBeNull();
    send.mockRejectedValueOnce(
      new InvalidRequestException({ message: 'no cluster', $metadata: {} }) as never
    );
    expect(await importPart({ [cluster]: CLUSTER }, 'part')).toBeNull();
  });

  it('asks nothing without an id or a known cluster', async () => {
    expect(await importPart({ [cluster]: CLUSTER })).toBeNull();
    expect(await importPart({ [cluster]: { Ref: 'Cluster' } }, 'part')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('throws a failed read', async () => {
    send.mockRejectedValueOnce(new Error('throttled') as never);
    await expect(importPart({ [cluster]: CLUSTER }, 'part')).rejects.toThrow('throttled');
  });
});
