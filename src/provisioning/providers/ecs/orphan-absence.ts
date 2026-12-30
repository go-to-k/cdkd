import {
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  type ECSClient,
} from '@aws-sdk/client-ecs';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import { arnInRegion } from '../orphan-absence-ids.js';
import {
  clusterNameFromServiceArn,
  describeListedNothingGone,
  isDeregisteredTaskDefinitionStatus,
  isTaskDefinitionMissingError,
  serviceNameFromServiceArn,
} from './shared.js';

type Failures = Array<{ reason?: string }> | undefined;

export async function readEcsResourceAbsence(
  client: ECSClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      if (!/^[A-Za-z0-9_-]+$/.test(physicalId)) return undefined;
      return readAbsenceInRegion(
        client,
        expectedRegion,
        async () => {
          const r = await client.send(new DescribeClustersCommand({ clusters: [physicalId] }));
          const listed = r.clusters ?? [];
          if (listed.length === 0)
            return describeListedNothingGone(r.failures as Failures) ? true : undefined;
          const c = listed.length === 1 ? listed[0] : undefined;
          if (c?.clusterName !== physicalId) return undefined;
          // ECS lists a deleted cluster as INACTIVE for a while.
          return c.status === 'INACTIVE';
        },
        (e) => errorNamed(e, 'ClusterNotFoundException')
      );
    case 'AWS::ECS::Service': {
      const cluster = clusterNameFromServiceArn(physicalId);
      if (cluster === undefined || serviceNameFromServiceArn(physicalId) === undefined) {
        return undefined;
      }
      if (!arnInRegion(physicalId, 'ecs', expectedRegion, /^service\//)) return undefined;
      return readAbsenceInRegion(
        client,
        expectedRegion,
        async () => {
          const r = await client.send(
            new DescribeServicesCommand({ cluster, services: [physicalId] })
          );
          const listed = r.services ?? [];
          if (listed.length === 0)
            return describeListedNothingGone(r.failures as Failures) ? true : undefined;
          const s = listed.length === 1 ? listed[0] : undefined;
          if (s?.serviceArn !== physicalId) return undefined;
          return s.status === 'INACTIVE';
        },
        (e) => errorNamed(e, 'ClusterNotFoundException', 'ServiceNotFoundException')
      );
    }
    case 'AWS::ECS::TaskDefinition':
      if (!/^arn:[^:]+:ecs:[^:]+:\d+:task-definition\/[^/:]+:\d+$/.test(physicalId)) {
        return undefined;
      }
      if (!arnInRegion(physicalId, 'ecs', expectedRegion, /^task-definition\/[^/:]+:\d+$/)) {
        return undefined;
      }
      return readAbsenceInRegion(
        client,
        expectedRegion,
        async () => {
          const r = await client.send(
            new DescribeTaskDefinitionCommand({ taskDefinition: physicalId })
          );
          const td = r.taskDefinition;
          if (td?.taskDefinitionArn !== physicalId) return undefined;
          return isDeregisteredTaskDefinitionStatus(td.status);
        },
        isTaskDefinitionMissingError
      );
    default:
      return undefined;
  }
}
