import { DescribeReplicationConfigurationsCommand } from '@aws-sdk/client-efs';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';

/**
 * A destination the template names by FileSystemId is the user's own, not a survivor. EFS refuses
 * to delete a destination until its replication config is gone.
 */

export interface EfsReplicaSurvivor {
  what: string;
  commands: readonly PasteableAwsCommand[];
  teardownCheck: PasteableAwsCommand;
}

export interface EfsReplicaFindings {
  survivors: EfsReplicaSurvivor[];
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

export function isNoReplication(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === 'ReplicationNotFound' || name === 'FileSystemNotFound';
}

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

export function everyDestinationDeclared(properties: Record<string, unknown> | undefined): boolean {
  const config = properties?.['ReplicationConfiguration'] as { Destinations?: unknown } | undefined;
  const destinations = config?.Destinations;
  if (!Array.isArray(destinations) || destinations.length === 0) return false;
  return destinations.every((d) => {
    const id = (d as { FileSystemId?: unknown } | null)?.FileSystemId;
    return typeof id === 'string' && id !== '';
  });
}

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

export const EFS_REPLICA_BILLING =
  'the destination file system keeps billing for the data it stores until it is deleted';

export function efsReplicaOrder(survivors: readonly EfsReplicaSurvivor[]): string {
  return (
    'Each destination refuses delete-file-system (FileSystemInUse) until its replication ' +
    'configuration has finished deleting, which can take over ten minutes after the source is ' +
    'gone: wait until ' +
    survivors.map((s) => s.teardownCheck.render()).join(' and ') +
    ' answers ReplicationNotFound, then delete it.'
  );
}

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
