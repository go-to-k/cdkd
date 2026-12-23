import { DeleteDBInstanceCommand, type DBCluster } from '@aws-sdk/client-rds';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { RDSProvider } from '../rds-provider.js';
import { httpEndpointFlag } from './cluster-members.js';

/**
 * RDS creates this writer itself; its recorded DbiResourceId keeps delete from removing a user's
 * same-named instance.
 */
export const EXPRESS_WRITER_RESOURCE_ID_KEY = 'cdkd:ExpressWriterResourceId';

export class ExpressWriterRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressWriterRefusal';
  }
}

export function sameDbIdentifier(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

export function expressWriterIdentifier(dbClusterIdentifier: string): string {
  return `${dbClusterIdentifier}-instance-1`;
}

export function expressConfigurationFlag(value: unknown): boolean | undefined | 'malformed' {
  return httpEndpointFlag(value);
}

export function recordedExpressWriterId(
  attributes: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const value = attributes?.[EXPRESS_WRITER_RESOURCE_ID_KEY];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export async function readExpressWriterId(
  this: RDSProvider,
  dbClusterIdentifier: string,
  mask: (text: string) => string
): Promise<string | undefined> {
  try {
    const writer = await this.describeDBInstance(expressWriterIdentifier(dbClusterIdentifier));
    return sameDbIdentifier(writer?.DBClusterIdentifier, dbClusterIdentifier)
      ? writer?.DbiResourceId
      : undefined;
  } catch (error) {
    this.logger.debug(
      mask(
        safeMsg`Could not read the express writer of DBCluster ${dbClusterIdentifier}: ${error instanceof Error ? error.name : 'unknown error'}`
      )
    );
    return undefined;
  }
}

export async function isOwnExpressWriter(
  this: RDSProvider,
  dbClusterIdentifier: string
): Promise<boolean> {
  try {
    const writer = await this.describeDBInstance(expressWriterIdentifier(dbClusterIdentifier));
    return sameDbIdentifier(writer?.DBClusterIdentifier, dbClusterIdentifier);
  } catch {
    return false;
  }
}

/** RDS accepts the cluster delete once the writer is deleting; do not wait for it to be gone. */
export async function deleteExpressWriter(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  cluster: DBCluster | undefined,
  recordedWriterId: string | undefined,
  protectionFlippedOff: boolean,
  mask: (text: string) => string
): Promise<boolean> {
  if (cluster === undefined) return false;
  if (cluster.DeletionProtection === true && !protectionFlippedOff) return false;
  const writerName = expressWriterIdentifier(physicalId);
  const members = cluster.DBClusterMembers ?? [];
  if (!members.some((member) => sameDbIdentifier(member.DBInstanceIdentifier, writerName))) {
    return false;
  }

  const refuse = (detail: string): never => {
    throw new ExpressWriterRefusal(detail);
  };

  const others: string[] = [];
  for (const member of members) {
    const name = member.DBInstanceIdentifier;
    if (name === undefined || sameDbIdentifier(name, writerName)) continue;
    const instance = await this.describeDBInstance(name).catch((error: unknown) => {
      if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return undefined;
      throw error;
    });
    if (instance !== undefined && instance.DBInstanceStatus !== 'deleting') others.push(name);
  }
  if (others.length > 0) {
    refuse(
      safeMsg`it still has DB instance(s) ${others.join(', ')} besides the writer express configuration created; delete them first, then re-run`
    );
  }

  if (recordedWriterId !== undefined) {
    const writer = await this.describeDBInstance(writerName).catch((error: unknown) => {
      if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return undefined;
      throw error;
    });
    if (writer === undefined) return false;
    if (writer.DbiResourceId !== recordedWriterId) {
      refuse(
        safeMsg`DB instance ${writerName} is not the writer express configuration created for it, so cdkd did not delete it; delete it yourself, then re-run`
      );
    }
  }

  // The reads above took time, and a writer deleted now would leave its cluster behind.
  throwIfDeadlineExpired();
  try {
    await this.getClient().send(
      new DeleteDBInstanceCommand({ DBInstanceIdentifier: writerName, SkipFinalSnapshot: true })
    );
  } catch (error) {
    if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return false;
    if (error instanceof Error && error.name === 'InvalidDBInstanceStateFault') {
      const state = await this.describeDBInstance(writerName).catch(() => undefined);
      if (state?.DBInstanceStatus === 'deleting') return true;
    }
    throw error;
  }
  this.logger.debug(
    mask(safeMsg`Deleted the express writer ${writerName} of DBCluster ${logicalId}`)
  );
  return true;
}
