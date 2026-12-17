import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { type ReplicaSourceChange, sameReplicaSource } from './read-replica.js';

/**
 * go-to-k/cdkd#8535: `cdkd drift` reads `ManageMasterUserPassword` (DB
 * instance and DB cluster) from the managed secret's presence. A declared
 * `false` that was turned on out of band cannot be reverted: RDS turns the
 * managed password off only beside a new `MasterUserPassword`, which a revert
 * (built from the read) does not hold, so it is refused before any write.
 * Turning a declared `true` back on needs no password and goes through; a
 * recorded `MasterUserSecret` with no declared `true` is refused too.
 */
export function refuseManagedPasswordOffRevert(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  { resourceType, logicalId, physicalId }: ResourceNames
): void {
  const secret = properties['MasterUserSecret'];
  if (
    secret !== null &&
    typeof secret === 'object' &&
    previousProperties['MasterUserSecret'] === undefined &&
    coerceCfnBoolean(properties['ManageMasterUserPassword']) !== true
  ) {
    // A recorded secret whose managed password is off now, with no declared
    // `true` to turn it on: RDS takes the secret's key only beside `true`.
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: drift --revert cannot restore MasterUserSecret: the managed master password is off, and the template does not declare ManageMasterUserPassword: true, which RDS needs to create the secret again. Nothing was changed. Declare it and run ${proseQuoted(cdkdRemedy('cdkd deploy'))}, or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const password = properties['MasterUserPassword'];
  if (
    coerceCfnBoolean(properties['ManageMasterUserPassword']) !== false ||
    coerceCfnBoolean(previousProperties['ManageMasterUserPassword']) !== true ||
    // A mask or an unresolved reference is no password RDS would take.
    (typeof password === 'string' &&
      password !== '' &&
      !/^\*+$/.test(password) &&
      dynamicReferenceTokens(password).length === 0)
  ) {
    return;
  }
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: drift --revert cannot restore ManageMasterUserPassword: false: RDS turns the managed master password off only together with a new MasterUserPassword, which a revert does not hold. Nothing was changed. Turn it off with ${proseQuoted(cdkdRemedy('cdkd deploy'))} and a MasterUserPassword declared, or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

interface ResourceNames {
  readonly resourceType: string;
  readonly logicalId: string;
  readonly physicalId: string;
}

/**
 * go-to-k/cdkd#8510: `cdkd drift` reads a DB instance's replica source back,
 * so it reports a replica promoted (or re-pointed) out of band. No call makes
 * an instance a replica again, so `drift --revert` refuses before any write,
 * as the DB cluster's revert refuses its replica source
 * (`cluster-revert-refusals.ts`): the update's warn-and-record path would write
 * the other keys and record the live absence, hiding the difference. The
 * previous side of a revert is the live read, whose source is an ARN; the
 * desired one may spell the same source bare or in another case.
 */
export function refuseUnrestorableReplicaSource(
  sourceChange: ReplicaSourceChange,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  own: { region?: string },
  { resourceType, logicalId, physicalId }: ResourceNames
): void {
  if (sourceChange.kind !== 'immutable') return;
  const unkept = sourceChange.keys.filter((key) => {
    const desired = properties[key];
    const live = previousProperties[key];
    return !(
      typeof desired === 'string' &&
      typeof live === 'string' &&
      sameReplicaSource(desired, live, own)
    );
  });
  if (unkept.length === 0) return;
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: drift --revert cannot restore ${unkept.join(' and ')}: an instance becomes a read replica only when it is created, so one promoted or re-pointed out of band cannot be made a replica of its recorded source again. Nothing was changed. Replace the instance, or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}
