import { coerceCfnBoolean } from '../../config-shape.js';
import { slowCcOperationTimeoutMs } from '../../slow-cc-operation-timeouts.js';

export const RDS_DELETE_WAIT_MS = Math.max(
  1_800_000,
  slowCcOperationTimeoutMs('AWS::RDS::DBCluster', 'DELETE'),
  slowCcOperationTimeoutMs('AWS::RDS::DBInstance', 'DELETE')
);

export function deleteAutomatedBackupsInput(properties: Record<string, unknown> | undefined): {
  DeleteAutomatedBackups?: boolean;
} {
  // Any case: state may hold 'False', which must keep the backups rather than take AWS's default
  // (delete).
  const value = coerceCfnBoolean(properties?.['DeleteAutomatedBackups']);
  return value === undefined ? {} : { DeleteAutomatedBackups: value };
}

export function recordedGlobalClusterIdentifier(
  properties: Record<string, unknown> | undefined
): string | undefined {
  const value = properties?.['GlobalClusterIdentifier'];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function readableGlobalClusterId(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

export const usableGlobalClusterId = (value: unknown): boolean => typeof value === 'string';

export function replicationSourceOf(
  properties: Record<string, unknown> | undefined
): string | undefined {
  const value = properties?.['ReplicationSourceIdentifier'];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export type GlobalClusterUpdate =
  | { kind: 'none' }
  | { kind: 'keep' }
  | { kind: 'drop' }
  | { kind: 'detach'; globalClusterId: string };

export const GLOBAL_CLUSTER_CHANGE_REFUSED = `GlobalClusterIdentifier cannot be added or changed on an existing DB cluster unless the cluster is already a member of that global cluster (CloudFormation answers the same change with a new DB cluster, as a cdkd deploy of the template does with --force-stateful-recreation). To join a different global cluster, replace the cluster, for example with a new DBClusterIdentifier`;

export const HTTP_ENDPOINT_BUSY_FAULTS: ReadonlySet<string> = new Set([
  'InvalidResourceStateFault',
  'InvalidDBClusterStateFault',
]);

export const HTTP_ENDPOINT_MAX_ATTEMPTS = 8;

export const TRANSIENT_DETACH_FAULTS: ReadonlySet<string> = new Set([
  'InvalidDBClusterStateFault',
  'InvalidGlobalClusterStateFault',
  'ThrottlingException',
  'Throttling',
  'RequestLimitExceeded',
]);

export function isDbIdentifier(id: string): boolean {
  return id.length <= 63 && /^[A-Za-z](?:-?[A-Za-z0-9])*$/.test(id);
}

export function awsErrorName(error: unknown): string {
  return (error as { name?: string } | undefined)?.name ?? '';
}

/**
 * Must be rethrown before the not-found check: a global-cluster "not found" message would report
 * the live cluster deleted.
 */
export class GlobalClusterDetachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlobalClusterDetachError';
  }
}

export function securityGroupListChanged(
  sent: readonly string[] | undefined,
  previous: unknown
): boolean {
  if (sent === undefined) return false;
  const before = Array.isArray(previous)
    ? previous.filter((id): id is string => typeof id === 'string')
    : [];
  return [...sent].sort().join(' ') !== [...before].sort().join(' ');
}
