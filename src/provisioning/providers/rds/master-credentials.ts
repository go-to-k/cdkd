import { isDeepStrictEqual } from 'node:util';
import { type MasterUserAuthenticationType } from '@aws-sdk/client-rds';
import type { UpdateContext } from '../../../types/resource.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { instanceValueChanged } from './instance-members.js';

/**
 * Don't add these types to CHANGED_PROPERTIES_CONSUMER_TYPES: RDS never returns the password.
 * Never log values.
 */
function propertyChangedForUpdate(
  key: string,
  desired: unknown,
  recorded: unknown,
  context: UpdateContext | undefined
): boolean {
  const changedProperties = context?.changedProperties;
  if (changedProperties !== undefined) return changedProperties.has(key);
  return holdsRecordedStandIn(recorded) || !isDeepStrictEqual(desired, recorded);
}

function holdsRecordedStandIn(value: unknown): boolean {
  if (typeof value === 'string') {
    return value === SECRET_MASK || dynamicReferenceTokens(value).length > 0;
  }
  if (Array.isArray(value)) return value.some(holdsRecordedStandIn);
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(holdsRecordedStandIn);
  }
  return false;
}

/**
 * RDS treats ANY supplied password as a credential reset, so send it only when the template
 * changed it.
 */
export function masterUserPasswordToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string | undefined {
  const desired = properties['MasterUserPassword'];
  if (desired === undefined || desired === null) return undefined;
  return propertyChangedForUpdate(
    'MasterUserPassword',
    desired,
    previousProperties['MasterUserPassword'],
    context
  )
    ? (desired as string)
    : undefined;
}

/**
 * Send these on any credential change: turning management off needs the password; a KMS key is
 * accepted only when turning it on.
 */
export function masterCredentialSettingsChanged(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  return (
    propertyChangedForUpdate(
      'MasterUserPassword',
      properties['MasterUserPassword'],
      previousProperties['MasterUserPassword'],
      context
    ) ||
    propertyChangedForUpdate(
      'ManageMasterUserPassword',
      properties['ManageMasterUserPassword'],
      previousProperties['ManageMasterUserPassword'],
      context
    ) ||
    propertyChangedForUpdate(
      'MasterUserSecret',
      properties['MasterUserSecret'],
      previousProperties['MasterUserSecret'],
      context
    )
  );
}

/**
 * RDS refuses iam-db-auth beside a managed password unless the call turns it off, and password
 * type unless the call carries a password or turns management on.
 */
export function managedPasswordSettingRides(
  credentialSettingsChanged: boolean,
  authenticationType: MasterUserAuthenticationType | undefined
): boolean {
  return credentialSettingsChanged || authenticationType !== undefined;
}

/**
 * A switch to password needs the password (even unchanged) or managed=true in the same call; the
 * KMS key only rides the latter.
 */
export function passwordAuthenticationCompanion(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  authenticationType: MasterUserAuthenticationType | undefined
): { kind: 'managed' } | { kind: 'password'; password: string } | { kind: 'missing' } | undefined {
  if (authenticationType !== 'password') return undefined;
  if (String(properties['ManageMasterUserPassword']) === 'true') {
    // Re-send the KMS key only when switching from another recorded type: RDS refuses it on an
    // already managed resource.
    const previous = previousProperties['MasterUserAuthenticationType'];
    return previous != null && previous !== '' && previous !== 'password'
      ? { kind: 'managed' }
      : undefined;
  }
  const password = properties['MasterUserPassword'];
  return typeof password === 'string' && password !== ''
    ? { kind: 'password', password }
    : { kind: 'missing' };
}

export function passwordAuthenticationMissingText(resourceType: string, logicalId: string): string {
  return (
    `${resourceType} ${logicalId}: MasterUserAuthenticationType changes to password, which RDS ` +
    `accepts only beside a master password or the managed one in the same call, and the ` +
    `template declares neither MasterUserPassword nor ManageMasterUserPassword: true. ` +
    `Nothing was applied. Declare one of them.`
  );
}

export function masterUserAuthenticationTypeToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): MasterUserAuthenticationType | undefined {
  return instanceValueChanged(
    properties,
    previousProperties,
    'MasterUserAuthenticationType',
    context
  )
    ? (properties['MasterUserAuthenticationType'] as MasterUserAuthenticationType)
    : undefined;
}

export function managedPasswordOnRemoval(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  const previous = previousProperties['ManageMasterUserPassword'];
  return (
    properties['ManageMasterUserPassword'] === undefined &&
    (previous === true || previous === 'true')
  );
}
