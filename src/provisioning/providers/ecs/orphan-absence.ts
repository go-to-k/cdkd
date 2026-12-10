/**
 * go-to-k/cdkd#7977: `ECSProvider.readResourceAbsence`, keyed on the physical
 * id `create()` returns: the cluster NAME, the service ARN (long format: it
 * names the cluster), the task definition revision ARN.
 */
import {
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  type ECSClient,
} from '@aws-sdk/client-ecs';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import {
  clusterNameFromServiceArn,
  describeListedNothingGone,
  isDeregisteredTaskDefinitionStatus,
  isTaskDefinitionMissingError,
  serviceNameFromServiceArn,
} from './shared.js';

/** `Failure.reason` is `string | undefined`; the shared predicate reads it the same way. */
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
          // ECS keeps a DELETED cluster listed as `INACTIVE` for a while, and a new
          // cluster can take its name: nothing is left to delete (#4272's rule).
          return c.status === 'INACTIVE';
        },
        (e) => errorNamed(e, 'ClusterNotFoundException')
      );
    case 'AWS::ECS::Service': {
      // Only the long-format ARN names the cluster; a short one would ask the default cluster.
      const cluster = clusterNameFromServiceArn(physicalId);
      if (cluster === undefined || serviceNameFromServiceArn(physicalId) === undefined) {
        return undefined;
      }
      if (!arnInRegion(physicalId, expectedRegion)) return undefined;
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
          // `INACTIVE` is a deleted service ECS still lists; `DRAINING` still exists.
          return s.status === 'INACTIVE';
        },
        // The cluster is a segment of the ARN: a service cannot outlive it.
        (e) => errorNamed(e, 'ClusterNotFoundException', 'ServiceNotFoundException')
      );
    }
    case 'AWS::ECS::TaskDefinition':
      if (!/^arn:[^:]+:ecs:[^:]+:\d+:task-definition\/[^/:]+:\d+$/.test(physicalId)) {
        return undefined;
      }
      if (!arnInRegion(physicalId, expectedRegion)) return undefined;
      return readAbsenceInRegion(
        client,
        expectedRegion,
        async () => {
          const r = await client.send(
            new DescribeTaskDefinitionCommand({ taskDefinition: physicalId })
          );
          const td = r.taskDefinition;
          if (td?.taskDefinitionArn !== physicalId) return undefined;
          // A revision is never deleted outright: `delete()` deregisters it, which
          // leaves it `INACTIVE` (then `DELETE_IN_PROGRESS`). Either is cdkd's
          // delete already done, as `readCurrentState` reads it (#4272).
          return isDeregisteredTaskDefinitionStatus(td.status);
        },
        // ECS's own not-found answer for a revision; no error name of its own.
        isTaskDefinitionMissingError
      );
    default:
      return undefined;
  }
}

/** Whether the ARN's region segment is `expectedRegion` (the client sends there). */
function arnInRegion(arn: string, expectedRegion: string): boolean {
  const region = arn.split(':')[3];
  return (
    region !== undefined &&
    region !== '' &&
    canonicalizeRegion(region) === canonicalizeRegion(expectedRegion.trim())
  );
}
