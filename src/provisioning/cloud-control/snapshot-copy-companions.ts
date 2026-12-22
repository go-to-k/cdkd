import { DescribeClusterSnapshotsCommand, DescribeClustersCommand } from '@aws-sdk/client-redshift';
import {
  GetNamespaceCommand,
  ListSnapshotCopyConfigurationsCommand,
  ListSnapshotsCommand,
} from '@aws-sdk/client-redshift-serverless';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';
import type {
  CompanionSink,
  DeleteCompanionDeps,
  DeleteCompanionRow,
} from './delete-companions.js';

interface Sender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

export interface SnapshotCopyDeps {
  region: string;
  redshiftIn: (region: string) => Sender;
  redshiftServerlessIn: (region: string) => Sender;
  mask?: ((text: string) => string) | undefined;
  signal?: AbortSignal | undefined;
}

export interface SnapshotCopySurvivor {
  what: string;
  commands: readonly PasteableAwsCommand[];
}

export interface SnapshotCopyCapture {
  regions: string[];
  /**
   * Run `after` under the report's deadline signal, not the pre-delete read's, which is already
   * aborted.
   */
  after: (signal?: AbortSignal) => Promise<SnapshotCopySurvivor[]>;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function opts(signal: AbortSignal | undefined): { abortSignal: AbortSignal } | undefined {
  return signal !== undefined ? { abortSignal: signal } : undefined;
}

export function declaresClusterSnapshotCopy(
  properties: Record<string, unknown> | undefined
): boolean {
  return str(properties?.['DestinationRegion']) !== undefined;
}

export function declaresNamespaceSnapshotCopy(
  properties: Record<string, unknown> | undefined
): boolean {
  const configs = properties?.['SnapshotCopyConfigurations'];
  return Array.isArray(configs) && configs.length > 0;
}

export const SNAPSHOT_COPY_BILLING =
  'the copied snapshots keep billing for their storage until they are deleted or their copy retention period ends';

/**
 * Trust live copy status, not the record (CFn create ignores DestinationRegion). Match cluster
 * creation time: names get reused.
 */
export async function readClusterSnapshotCopy(
  clusterIdentifier: string,
  deps: SnapshotCopyDeps
): Promise<SnapshotCopyCapture | undefined> {
  let response: {
    Clusters?: Array<{
      ClusterCreateTime?: Date | string;
      ClusterSnapshotCopyStatus?: { DestinationRegion?: string; RetentionPeriod?: number };
    }>;
  };
  try {
    response = (await deps
      .redshiftIn(deps.region)
      .send(
        new DescribeClustersCommand({ ClusterIdentifier: clusterIdentifier }),
        opts(deps.signal)
      )) as typeof response;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ClusterNotFoundFault') return undefined;
    throw error;
  }
  const cluster = response.Clusters?.[0];
  const destination = str(cluster?.ClusterSnapshotCopyStatus?.DestinationRegion);
  const created = timeOf(cluster?.ClusterCreateTime);
  const retention = cluster?.ClusterSnapshotCopyStatus?.RetentionPeriod;
  const expiry =
    typeof retention === 'number' && retention > 0
      ? `when the copy retention period (${retention} days from the copy) ends`
      : 'when the copy retention period ends';
  if (destination === undefined || created === undefined) return undefined;
  const cmd = pasteableAwsCommand(deps.mask);
  return {
    regions: [destination],
    after: async (signal) => {
      const survivors: SnapshotCopySurvivor[] = [];
      let marker: string | undefined;
      const seenMarkers = new Set<string>();
      do {
        const page = (await deps.redshiftIn(destination).send(
          new DescribeClusterSnapshotsCommand({
            ClusterIdentifier: clusterIdentifier,
            ...(marker !== undefined && { Marker: marker }),
          }),
          opts(signal)
        )) as {
          Snapshots?: Array<{
            SnapshotIdentifier?: string;
            SnapshotType?: string;
            SourceRegion?: string;
            ClusterCreateTime?: Date | string;
          }>;
          Marker?: string;
        };
        for (const s of page.Snapshots ?? []) {
          const id = str(s.SnapshotIdentifier);
          if (id === undefined || s.SourceRegion !== deps.region) continue;
          if (timeOf(s.ClusterCreateTime) !== created) continue;
          // Redshift refuses to delete automated snapshot copies; they go when retention ends.
          survivors.push(
            s.SnapshotType === 'automated'
              ? {
                  what:
                    `Redshift automated snapshot ${id} in ${destination}, copied by the ` +
                    `cross-region snapshot copy; Redshift deletes it ${expiry}, and refuses to ` +
                    `delete it sooner`,
                  commands: [],
                }
              : {
                  what:
                    `Redshift snapshot ${id} in ${destination}, which may have been created by ` +
                    `the cross-region snapshot copy: check it before deleting it`,
                  commands: [
                    cmd`aws redshift delete-cluster-snapshot --snapshot-identifier ${id} --snapshot-cluster-identifier ${clusterIdentifier} --region ${destination}`,
                  ],
                }
          );
        }
        marker = nextToken(seenMarkers, str(page.Marker));
      } while (marker !== undefined);
      return survivors;
    },
  };
}

/**
 * Match the namespace id in `namespaceArn` (region = destination): a later namespace can reuse the
 * name.
 */
export async function readNamespaceSnapshotCopy(
  namespaceName: string,
  deps: SnapshotCopyDeps
): Promise<SnapshotCopyCapture | undefined> {
  const client = deps.redshiftServerlessIn(deps.region);
  let namespace: { namespace?: { namespaceId?: string } };
  try {
    namespace = (await client.send(
      new GetNamespaceCommand({ namespaceName }),
      opts(deps.signal)
    )) as typeof namespace;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') {
      return undefined;
    }
    throw error;
  }
  const namespaceId = str(namespace.namespace?.namespaceId);
  if (namespaceId === undefined) return undefined;
  const regions = new Set<string>();
  let configToken: string | undefined;
  const seenConfigTokens = new Set<string>();
  do {
    const page = (await client.send(
      new ListSnapshotCopyConfigurationsCommand({
        namespaceName,
        ...(configToken !== undefined && { nextToken: configToken }),
      }),
      opts(deps.signal)
    )) as {
      snapshotCopyConfigurations?: Array<{ destinationRegion?: string }>;
      nextToken?: string;
    };
    for (const c of page.snapshotCopyConfigurations ?? []) {
      const region = str(c.destinationRegion);
      if (region !== undefined) regions.add(region);
    }
    configToken = nextToken(seenConfigTokens, str(page.nextToken));
  } while (configToken !== undefined);
  if (regions.size === 0) return undefined;
  const cmd = pasteableAwsCommand(deps.mask);
  const sorted = [...regions].sort();
  return {
    regions: sorted,
    after: async (signal) => {
      const survivors: SnapshotCopySurvivor[] = [];
      for (const region of sorted) {
        let token: string | undefined;
        const seenTokens = new Set<string>();
        do {
          const page = (await deps.redshiftServerlessIn(region).send(
            new ListSnapshotsCommand({
              namespaceName,
              ...(token !== undefined && { nextToken: token }),
            }),
            opts(signal)
          )) as {
            snapshots?: Array<{ snapshotName?: string; namespaceArn?: string }>;
            nextToken?: string;
          };
          for (const s of page.snapshots ?? []) {
            const name = str(s.snapshotName);
            if (name === undefined) continue;
            if (!(s.namespaceArn ?? '').endsWith(`:namespace/${namespaceId}`)) continue;
            survivors.push({
              what:
                `Redshift Serverless snapshot ${name} in ${region}, which may have been created ` +
                `by the snapshot copy configuration: check it before deleting it`,
              commands: [
                cmd`aws redshift-serverless delete-snapshot --snapshot-name ${name} --region ${region}`,
              ],
            });
          }
          token = nextToken(seenTokens, str(page.nextToken));
        } while (token !== undefined);
      }
      return survivors;
    },
  };
}

function nextToken(seen: Set<string>, next: string | undefined): string | undefined {
  if (next === undefined || seen.has(next)) return undefined;
  seen.add(next);
  return next;
}

function timeOf(value: Date | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

function copyDeps(deps: DeleteCompanionDeps): SnapshotCopyDeps {
  return {
    region: deps.region,
    redshiftIn: deps.clients.redshiftIn,
    redshiftServerlessIn: deps.clients.redshiftServerlessIn,
    mask: deps.mask,
    signal: deps.signal,
  };
}

function toSink(capture: SnapshotCopyCapture | undefined, sink: CompanionSink): void {
  if (capture === undefined) return;
  sink.billing = SNAPSHOT_COPY_BILLING;
  sink.after = capture.after;
}

const hint = pasteableAwsCommand();

const RS_CLUSTER_EVIDENCE =
  '#8557: Cloud Control and CloudFormation deletes both sent DeleteCluster with ' +
  'SkipFinalClusterSnapshot; the source automated snapshots went, the us-west-2 automated and ' +
  'manual copies stayed, and the managed master secret was deleted with the cluster';
const RSS_NAMESPACE_EVIDENCE =
  '#8557: Cloud Control and CloudFormation deletes of a namespace with a us-west-2 copy ' +
  'configuration left the copied snapshot in us-west-2';

export const SNAPSHOT_COPY_ROWS: Readonly<Record<string, DeleteCompanionRow>> = {
  'AWS::Redshift::Cluster': {
    service: 'Redshift',
    read: async (physicalId, properties, deps, sink) => {
      if (!declaresClusterSnapshotCopy(properties)) return;
      toSink(await readClusterSnapshotCopy(physicalId, copyDeps(deps)), sink);
    },
    findBy: (region) =>
      `the snapshots copied from ${region} in the copy's destination region ` +
      `(${hint`aws redshift describe-cluster-snapshots --cluster-identifier CLUSTER_ID --region DESTINATION_REGION`.render()}; ` +
      `a copy's SourceRegion is ${region})`,
    evidence: RS_CLUSTER_EVIDENCE,
    namesSameServiceCopy: true,
    survivorsMayBeTheUsers: true,
  },
  'AWS::RedshiftServerless::Namespace': {
    service: 'Redshift Serverless',
    read: async (physicalId, properties, deps, sink) => {
      if (!declaresNamespaceSnapshotCopy(properties)) return;
      toSink(await readNamespaceSnapshotCopy(physicalId, copyDeps(deps)), sink);
    },
    findBy: () =>
      `the snapshots copied to each destination region of the copy configuration ` +
      `(${hint`aws redshift-serverless list-snapshots --namespace-name NAMESPACE --region DESTINATION_REGION`.render()})`,
    evidence: RSS_NAMESPACE_EVIDENCE,
    namesSameServiceCopy: true,
    survivorsMayBeTheUsers: true,
  },
};
