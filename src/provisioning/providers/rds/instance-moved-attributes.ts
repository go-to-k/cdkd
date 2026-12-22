import type { DBInstance, ModifyDBInstanceCommandInput } from '@aws-sdk/client-rds';
import type { UpdateContext } from '../../../types/resource.js';
import { instanceValueChanged } from './instance-members.js';

/**
 * RDS applies these after ModifyDBInstance returns; until then reads show the old value, the new
 * one under PendingModifiedValues.
 */
export interface MovedAttributeChanges {
  readonly port?: number;
  readonly caIdentifier?: string;
  /**
   * Wait on a CA change only with CertificateRotationRestart true; otherwise the old certificate
   * may stay in use until a reboot.
   */
  readonly caRotationRestarts?: boolean;
  readonly caRotatesInPlace?: boolean;
  readonly multiAZ?: boolean;
}

export type MovedChange = 'port' | 'caIdentifier' | 'multiAZ';

const MOVED_KEYS = {
  port: ['Endpoint.Port', 'ListenerEndpoint.Port'],
  caIdentifier: ['CertificateDetails.CAIdentifier', 'CertificateDetails.ValidTill'],
  multiAZ: ['SecondaryAvailabilityZone'],
} as const satisfies Record<MovedChange, readonly string[]>;

export function movedAttributeChanges(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  backfillMembers: Partial<ModifyDBInstanceCommandInput>,
  context: UpdateContext | undefined
): MovedAttributeChanges | undefined {
  const changes: {
    port?: number;
    caIdentifier?: string;
    caRotationRestarts?: boolean;
    multiAZ?: boolean;
  } = {};
  // A cluster member's port is the cluster's, so its own Port never moves it.
  const clusterMember =
    typeof properties['DBClusterIdentifier'] === 'string' &&
    properties['DBClusterIdentifier'] !== '';
  if (!clusterMember && instanceValueChanged(properties, previousProperties, 'Port', context)) {
    const port = Number(properties['Port']);
    if (Number.isInteger(port)) changes.port = port;
  }
  if (backfillMembers.CACertificateIdentifier !== undefined) {
    changes.caIdentifier = backfillMembers.CACertificateIdentifier;
    changes.caRotationRestarts = String(properties['CertificateRotationRestart']) === 'true';
  }
  if (backfillMembers.MultiAZ !== undefined) {
    changes.multiAZ = String(backfillMembers.MultiAZ) === 'true';
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

/** Compare with the value SENT: a read before RDS registers the change must count as unapplied. */
export function unappliedMovedChanges(
  changes: MovedAttributeChanges,
  instance: DBInstance | undefined
): MovedChange[] {
  const pending = instance?.PendingModifiedValues;
  const unapplied: MovedChange[] = [];
  if (
    changes.port !== undefined &&
    (instance?.Endpoint?.Port !== changes.port ||
      (instance?.ListenerEndpoint !== undefined &&
        instance.ListenerEndpoint.Port !== changes.port) ||
      pending?.Port !== undefined)
  ) {
    unapplied.push('port');
  }
  if (
    changes.caIdentifier !== undefined &&
    (!sameCertificate(instance?.CACertificateIdentifier, changes.caIdentifier) ||
      !sameCertificate(instance?.CertificateDetails?.CAIdentifier, changes.caIdentifier) ||
      (changes.caRotationRestarts === true && pending?.CACertificateIdentifier !== undefined))
  ) {
    unapplied.push('caIdentifier');
  }
  if (
    changes.multiAZ !== undefined &&
    (instance?.MultiAZ !== changes.multiAZ ||
      pending?.MultiAZ !== undefined ||
      // Multi-AZ conversion is done once the standby zone is named, or `available` for
      // configurations that name none.
      (changes.multiAZ &&
        instance?.SecondaryAvailabilityZone === undefined &&
        instance?.DBInstanceStatus !== 'available'))
  ) {
    unapplied.push('multiAZ');
  }
  return unapplied;
}

export function blockingMovedChanges(
  changes: MovedAttributeChanges,
  unapplied: readonly MovedChange[]
): MovedChange[] {
  return unapplied.filter(
    (change) =>
      change !== 'caIdentifier' ||
      changes.caRotationRestarts === true ||
      changes.caRotatesInPlace === true
  );
}

export function waitsForMovedChanges(changes: MovedAttributeChanges): boolean {
  return (
    changes.port !== undefined ||
    changes.multiAZ !== undefined ||
    (changes.caIdentifier !== undefined &&
      (changes.caRotationRestarts === true || changes.caRotatesInPlace === true))
  );
}

function sameCertificate(live: string | undefined, sent: string): boolean {
  return live !== undefined && live.toLowerCase() === sent.toLowerCase();
}

/** Leave unapplied keys absent rather than record the stale old value. */
export function withoutUnappliedMovedAttributes(
  attributes: Record<string, unknown>,
  unapplied: readonly MovedChange[]
): Record<string, unknown> {
  if (unapplied.length === 0) return attributes;
  const dropped = new Set<string>(unapplied.flatMap((change) => MOVED_KEYS[change]));
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => !dropped.has(key)));
}

export function pendingMovedAttributeKeys(
  instance: DBInstance | undefined,
  properties: Readonly<Record<string, unknown>> = {}
): string[] {
  const pending = instance?.PendingModifiedValues;
  if (pending === undefined) return [];
  const changes: MovedChange[] = [];
  if (pending.Port !== undefined) changes.push('port');
  if (
    pending.CACertificateIdentifier !== undefined &&
    String(properties['CertificateRotationRestart']) === 'true'
  ) {
    changes.push('caIdentifier');
  }
  if (pending.MultiAZ !== undefined) changes.push('multiAZ');
  return changes.flatMap((change) => MOVED_KEYS[change]);
}

export function movedChangesText(changes: MovedAttributeChanges): string {
  return [
    changes.port !== undefined ? 'port' : undefined,
    changes.caIdentifier !== undefined ? 'CA certificate' : undefined,
    changes.multiAZ !== undefined ? 'Multi-AZ' : undefined,
  ]
    .filter((word): word is string => word !== undefined)
    .join(', ')
    .concat(' change');
}

export async function withCertificateRotationInPlace(
  changes: MovedAttributeChanges | undefined,
  engine: string | undefined,
  engineVersion: string | undefined,
  readSupport: (engine: string, engineVersion: string) => Promise<boolean | undefined>,
  onUnreadable: (error: unknown) => void
): Promise<MovedAttributeChanges | undefined> {
  if (
    changes?.caIdentifier === undefined ||
    changes.caRotationRestarts === true ||
    engine === undefined ||
    engine === '' ||
    engineVersion === undefined ||
    engineVersion === ''
  ) {
    return changes;
  }
  const supports = await readSupport(engine, engineVersion).catch((error: unknown) => {
    onUnreadable(error);
    return undefined;
  });
  return supports === true ? { ...changes, caRotatesInPlace: true } : changes;
}
