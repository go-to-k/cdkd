import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { type ReplicaSourceChange, sameReplicaSource } from './read-replica.js';

/**
 * RDS turns the managed password off only beside a new MasterUserPassword, which a revert does not
 * hold.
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
 * No call makes an instance a replica again: refuse before any write, or the live absence gets
 * recorded.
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
