import { EMRClient, InvalidRequestException } from '@aws-sdk/client-emr';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import { planOrphanAdoption } from '../../../src/deployment/orphan-adoption.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';

const CLUSTER = 'j-CLUSTER1';

describe.each([
  {
    type: 'AWS::EMR::InstanceFleetConfig',
    provider: () => new EMRInstanceFleetConfigProvider(),
    cluster: 'ClusterId',
    role: 'InstanceFleetType',
    liveRole: 'InstanceFleetType',
    list: 'InstanceFleets',
    attribute: 'InstanceFleetId',
  },
  {
    type: 'AWS::EMR::InstanceGroupConfig',
    provider: () => new EMRInstanceGroupConfigProvider(),
    cluster: 'JobFlowId',
    role: 'InstanceRole',
    liveRole: 'InstanceGroupType',
    list: 'InstanceGroups',
    attribute: 'InstanceGroupId',
  },
])('import of $type', ({ type, provider, cluster, role, liveRole, list, attribute }) => {
  const send = vi.spyOn(EMRClient.prototype, 'send');
  const declared = { [cluster]: CLUSTER, [role]: 'TASK' };
  const importPart = (properties: Record<string, unknown>, id?: string, fromCfn = false) =>
    provider().import({
      logicalId: 'Part',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties,
      ...(id !== undefined && { knownPhysicalId: id }),
      ...(fromCfn && { knownPhysicalIdFromCloudFormation: true }),
    });
  const answer = (...parts: { Id: string; State?: string; role?: string }[]) =>
    send.mockResolvedValueOnce({
      [list]: parts.map(({ Id, State = 'RUNNING', role = 'TASK' }) => ({
        Id,
        Status: { State },
        [liveRole]: role,
      })),
    } as never);
  const refused = () =>
    send.mockRejectedValueOnce(
      new InvalidRequestException({ message: 'not valid', $metadata: {} }) as never
    );
  afterEach(() => send.mockReset());

  it('records what create records', async () => {
    answer({ Id: 'other' }, { Id: 'part' });
    expect(await importPart(declared, 'part')).toEqual({
      physicalId: 'part',
      attributes: { Id: 'part', [attribute]: 'part' },
    });
    expect(send.mock.calls[0]![0].input).toEqual({ ClusterId: CLUSTER });
  });

  it('declines one the cluster does not hold, or that has ended', async () => {
    answer({ Id: 'other' });
    expect(await importPart(declared, 'part')).toBeNull();
    answer({ Id: 'part', State: 'TERMINATED' });
    expect(await importPart(declared, 'part')).toBeNull();
  });

  it('asks nothing without an id', async () => {
    expect(await importPart(declared)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('throws where it cannot tell, naming the cause', async () => {
    await expect(
      importPart({ ...declared, [cluster]: { Ref: 'Cluster' } }, 'part')
    ).rejects.toThrow(`${cluster} {"Ref":"Cluster"} is not known as a cluster id`);
    expect(send).not.toHaveBeenCalled();
    refused();
    await expect(importPart(declared, 'part')).rejects.toThrow(
      `EMR refused to list the instance ${type.includes('Fleet') ? 'fleet' : 'group'}s of cluster ${CLUSTER}`
    );
    send.mockRejectedValueOnce(new Error('throttled') as never);
    await expect(importPart(declared, 'part')).rejects.toThrow('throttled');
  });

  it('refuses a part with another role than the template gives', async () => {
    answer({ Id: 'part', role: 'CORE' });
    await expect(importPart(declared, 'part')).rejects.toThrow(
      `${role} is TASK in the template, but CORE on the instance`
    );
    answer({ Id: 'part', role: 'CORE' });
    await expect(importPart(declared, 'part', true)).rejects.toThrow('Refusing to import');
  });

  it('refuses a role it cannot read, whoever gave the id: destroy goes by the recorded role', async () => {
    for (const fromCloudFormation of [false, true]) {
      answer({ Id: 'part' });
      await expect(
        importPart({ ...declared, [role]: { Ref: 'Role' } }, 'part', fromCloudFormation)
      ).rejects.toThrow(`${role} is not known during import`);
    }
  });

  it('a cluster from another stack fails the row with the cause, not as "no matching resource"', async () => {
    const row = await importOne({
      logicalId: 'Part',
      resource: {
        Type: type,
        Properties: { ...declared, [cluster]: { 'Fn::ImportValue': 'shared-cluster' } },
      },
      stackName: 'S',
      region: 'us-east-1',
      providerRegistry: {
        hasProvider: () => true,
        getProvider: provider,
        getProviderFor: () => ({ provider: provider(), provisionedBy: 'sdk' }),
      } as unknown as ProviderRegistry,
      override: 'part',
      overrides: new Map([['Part', 'part']]),
      overrideFromCloudFormation: true,
    });
    expect(row.outcome).toBe('failed');
    expect(row.reason).toContain(`The reference in ${cluster} can go back after the import`);
    expect(row.reason).not.toContain('no matching AWS resource');
  });

  describe('as a record a rollback left', () => {
    const adopt = (properties: Record<string, unknown>) =>
      planOrphanAdoption({
        records: [
          {
            logicalId: 'Part',
            orphanedAt: 1,
            state: { physicalId: 'part', resourceType: type, properties },
          } as never,
        ],
        managedLogicalIds: new Set(),
        template: { Resources: {} },
        stackName: 'S',
        region: 'us-east-1',
        getProvider: provider,
        nameProperties: () => [],
        readSiblingClaims: async () => new Set(),
        logger: { debug: () => {} },
      });

    it('is kept while EMR gives no answer', async () => {
      refused();
      const byRefusal = await adopt(declared);
      const byCluster = await adopt({ ...declared, [cluster]: '***' });
      for (const { remaining, notices } of [byRefusal, byCluster]) {
        expect(remaining.map((r) => r.logicalId)).toEqual(['Part']);
        expect(notices[0]).toContain('could not confirm it exists');
      }
    });

    it('is dropped once EMR says it ended', async () => {
      answer({ Id: 'part', State: 'TERMINATED' });
      expect((await adopt(declared)).remaining).toEqual([]);
    });
  });
});
