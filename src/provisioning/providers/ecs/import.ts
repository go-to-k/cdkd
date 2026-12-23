import type { ECSProvider } from '../ecs-provider.js';
import {
  DescribeClustersCommand,
  DescribeTaskDefinitionCommand,
  type DescribeClustersCommandOutput,
  type DescribeTaskDefinitionCommandOutput,
} from '@aws-sdk/client-ecs';
import { verbosePointerTail } from '../../../utils/aws-failure-text.js';
import { generatedNameFor } from '../../resource-name.js';
import { chunks, withApiLimit } from '../../name-lookup.js';
import {
  isPlainImportValue,
  resolveExplicitPhysicalId,
  VALUE_NOT_SHOWN,
} from '../../import-helpers.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { displaySafe } from '../../../utils/display-safe.js';
import {
  clusterNameOfRef,
  isDeregisteredTaskDefinitionStatus,
  recordedServiceNames,
} from './shared.js';

export function generatedCreateName(
  this: ECSProvider,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  if (resourceType !== 'AWS::ECS::Cluster' || properties['ClusterName']) return undefined;
  return generatedNameFor('AWS::ECS::Cluster', logicalId);
}

export async function lookupNames(
  this: ECSProvider,
  resourceType: string,
  names: readonly string[]
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (resourceType !== 'AWS::ECS::Cluster') return found;
  const wanted = new Set(names);
  await Promise.all(
    chunks(names, 100).map((chunk) =>
      withApiLimit('ecs:DescribeClusters', 5, async () => {
        const resp = await this.getClient().send(new DescribeClustersCommand({ clusters: chunk }));
        const unanswered = (resp.failures ?? []).find((f) => f.reason !== 'MISSING');
        if (unanswered !== undefined) {
          throw new Error(
            `DescribeClusters did not answer: ${displaySafe(unanswered.reason ?? 'no reason given')}`
          );
        }
        for (const cluster of resp.clusters ?? []) {
          const name = cluster.clusterName;
          if (name !== undefined && wanted.has(name) && cluster.status !== 'INACTIVE') {
            found.set(name, name);
          }
        }
      })
    )
  );
  return found;
}

export async function importImpl(
  this: ECSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::ECS::Cluster':
      return this.importCluster(input);
    case 'AWS::ECS::Service':
      return this.importService(input);
    case 'AWS::ECS::TaskDefinition':
      return this.importTaskDefinition(input);
    default:
      return null;
  }
}

export async function importCluster(
  this: ECSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'ClusterName');
  if (explicit) {
    let resp: DescribeClustersCommandOutput;
    try {
      resp = await this.getClient().send(new DescribeClustersCommand({ clusters: [explicit] }));
    } catch (err) {
      if (this.isClusterNotFoundException(err) || this.isServiceNotFoundException(err)) {
        return null;
      }
      throw err;
    }
    // Read the response outside the `try`: its not-found arm matches message substrings. A deleted
    // cluster stays listed as INACTIVE with its name free.
    const cluster = resp.clusters?.[0];
    if (cluster?.clusterName) {
      return cluster.status !== 'INACTIVE'
        ? { physicalId: cluster.clusterName, attributes: {} }
        : null;
    }
    // Only a `MISSING` failure means the name is free; treating other failures as free would let a
    // create adopt an existing cluster.
    const unanswered = (resp.failures ?? []).find((f) => f.reason !== 'MISSING');
    if (unanswered !== undefined) {
      // `detail` is AWS free text that would reach persisted deploy failures: log it at debug
      // only.
      if (unanswered.detail !== undefined) {
        this.logger.debug(
          `DescribeClusters failure detail for cluster ${displaySafe(explicit)}: ${displaySafe(unanswered.detail)}`
        );
      }
      throw new Error(
        `DescribeClusters did not answer for cluster ${displaySafe(explicit)}: ` +
          `${displaySafe(unanswered.reason ?? 'no reason given')}` +
          (unanswered.detail !== undefined ? `.${verbosePointerTail()}` : '')
      );
    }
    return null;
  }
  return null;
}

export async function importService(
  this: ECSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    refuseServiceOnAnotherCluster(input.knownPhysicalId, input.properties['Cluster']);
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }
  return null;
}

/** Every later call addresses the template's cluster, where this service is not. */
function refuseServiceOnAnotherCluster(physicalId: string, declared: unknown): void {
  // An ARN in the old format names no cluster.
  const actual = recordedServiceNames(physicalId).cluster;
  // An unresolved intrinsic names no cluster to compare with.
  if (actual === undefined || (declared !== undefined && typeof declared !== 'string')) return;
  const cluster = declared ? clusterNameOfRef(declared) : 'default';
  if (cluster === actual) return;
  const shown = (name: string): string => (isPlainImportValue(name) ? name : VALUE_NOT_SHOWN);
  throw new Error(
    `the ID names a service in cluster ${shown(actual)}, but the template declares this service in ` +
      `cluster ${shown(cluster ?? '')}, so a later deploy or destroy would look for it there. Declare the ` +
      `service's cluster in the CDK code (cluster), or pass the ARN of the service in the cluster ` +
      `the template names.`
  );
}

export async function importTaskDefinition(
  this: ECSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    let resp: DescribeTaskDefinitionCommandOutput;
    try {
      resp = await this.getClient().send(
        new DescribeTaskDefinitionCommand({ taskDefinition: input.knownPhysicalId })
      );
    } catch (err) {
      if (this.isClusterNotFoundException(err) || this.isServiceNotFoundException(err)) {
        return null;
      }
      throw err;
    }
    if (isDeregisteredTaskDefinitionStatus(resp.taskDefinition?.status)) return null;
    const arn = resp.taskDefinition?.taskDefinitionArn;
    return arn ? { physicalId: arn, attributes: {} } : null;
  }
  return null;
}
