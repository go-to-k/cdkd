import { DescribeReplicationConfigurationsCommand } from '@aws-sdk/client-efs';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';

/**
 * go-to-k/cdkd#8546: what deleting an `AWS::EFS::FileSystem` that is the
 * SOURCE of a replication leaves in AWS. Cloud Control's delete (and
 * CloudFormation's, measured on #8546) sends `DeleteReplicationConfiguration`
 * then `DeleteFileSystem`, which keeps the destination file system, in
 * another region or as a One Zone copy, billing. EFS refuses
 * `DeleteFileSystem` on the destination (`FileSystemInUse`) until its
 * replication configuration has finished deleting, which can take over ten
 * minutes after the source is gone.
 *
 * A destination the template names by `FileSystemId` is the user's own file
 * system (often a resource of the same stack, deleted on its own); only one
 * EFS created for the replication is a survivor.
 */

/** One destination the delete leaves: what to say and the commands, in order. */
export interface EfsReplicaSurvivor {
  what: string;
  commands: readonly PasteableAwsCommand[];
  /** The read that shows when the destination's teardown has finished. */
  teardownCheck: PasteableAwsCommand;
}

export interface EfsReplicaFindings {
  survivors: EfsReplicaSurvivor[];
  /** Destinations EFS has not yet assigned a file system id to. */
  unidentified: string[];
}

interface ReplicationRead {
  Replications?:
    | Array<{
        SourceFileSystemId?: string | undefined;
        Destinations?:
          | Array<{
              FileSystemId?: string | undefined;
              Region?: string | undefined;
              Status?: string | undefined;
            }>
          | undefined;
      }>
    | undefined;
}

/** What `DescribeReplicationConfigurations` answers for a file system in no replication. */
export function isNoReplication(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === 'ReplicationNotFound' || name === 'FileSystemNotFound';
}

/** The `FileSystemId`s the record's `ReplicationConfiguration` declares (the user's own). */
function declaredDestinationIds(properties: Record<string, unknown> | undefined): Set<string> {
  const config = properties?.['ReplicationConfiguration'] as { Destinations?: unknown } | undefined;
  const ids = new Set<string>();
  if (!Array.isArray(config?.Destinations)) return ids;
  for (const destination of config.Destinations as unknown[]) {
    const id = (destination as { FileSystemId?: unknown } | null)?.FileSystemId;
    if (typeof id === 'string' && id !== '') ids.add(id);
  }
  return ids;
}

/**
 * Whether the record declares a replication whose every destination is named
 * by `FileSystemId`: the user's own file systems, so nothing is left to name
 * and the pre-delete read is skipped. EFS allows one destination per
 * replication, so a declared one is the whole answer.
 */
export function everyDestinationDeclared(properties: Record<string, unknown> | undefined): boolean {
  const config = properties?.['ReplicationConfiguration'] as { Destinations?: unknown } | undefined;
  const destinations = config?.Destinations;
  if (!Array.isArray(destinations) || destinations.length === 0) return false;
  return destinations.every((d) => {
    const id = (d as { FileSystemId?: unknown } | null)?.FileSystemId;
    return typeof id === 'string' && id !== '';
  });
}

/**
 * The destinations of the replication `fileSystemId` is the SOURCE of, from
 * a `DescribeReplicationConfigurations` answer, less the ones the template
 * declares by id. A file system that is only a destination names nothing:
 * its replication belongs to another source.
 */
export function efsReplicaSurvivors(
  read: ReplicationRead | undefined,
  fileSystemId: string,
  properties: Record<string, unknown> | undefined,
  sourceRegion: string,
  mask?: (text: string) => string
): EfsReplicaFindings {
  const findings: EfsReplicaFindings = { survivors: [], unidentified: [] };
  const declared = declaredDestinationIds(properties);
  const cmd = pasteableAwsCommand(mask);
  for (const replication of read?.Replications ?? []) {
    if (replication.SourceFileSystemId !== fileSystemId) continue;
    for (const destination of replication.Destinations ?? []) {
      const region =
        typeof destination.Region === 'string' && destination.Region !== ''
          ? destination.Region
          : sourceRegion;
      const id = destination.FileSystemId;
      if (typeof id !== 'string' || id === '') {
        findings.unidentified.push(
          `the replication destination in ${region}, which EFS had not yet assigned a file ` +
            `system id; find it with ` +
            cmd`aws efs describe-file-systems --region ${region}`.render()
        );
        continue;
      }
      if (declared.has(id)) continue;
      findings.survivors.push({
        what: `EFS file system ${id} in ${region} (the replication destination)`,
        commands: [cmd`aws efs delete-file-system --file-system-id ${id} --region ${region}`],
        teardownCheck: cmd`aws efs describe-replication-configurations --file-system-id ${id} --region ${region}`,
      });
    }
  }
  return findings;
}

/** What keeps costing, for the warning. */
export const EFS_REPLICA_BILLING =
  'the destination file system keeps billing for the data it stores until it is deleted';

/** The ordering the destination's delete needs, naming each destination's check. */
export function efsReplicaOrder(survivors: readonly EfsReplicaSurvivor[]): string {
  return (
    'Each destination refuses delete-file-system (FileSystemInUse) until its replication ' +
    'configuration has finished deleting, which can take over ten minutes after the source is ' +
    'gone: wait until ' +
    survivors.map((s) => s.teardownCheck.render()).join(' and ') +
    ' answers ReplicationNotFound, then delete it.'
  );
}

/** The read, abortable, through the caller's EFS client. */
export async function readEfsReplication(
  efs: { send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown> },
  fileSystemId: string,
  signal?: AbortSignal
): Promise<ReplicationRead | undefined> {
  try {
    return (await efs.send(
      new DescribeReplicationConfigurationsCommand({ FileSystemId: fileSystemId }),
      signal !== undefined ? { abortSignal: signal } : undefined
    )) as ReplicationRead;
  } catch (error) {
    if (isNoReplication(error)) return undefined;
    throw error;
  }
}
