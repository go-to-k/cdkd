import { isAwsAuthoredFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isTruthyCfnBoolean } from '../../data-delete-intent.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { COMPOSITE_ID_SEPARATOR } from '../../composite-id.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { Route53Provider } from '../route53-provider.js';
import type { ResourceRecordSet } from '@aws-sdk/client-route-53';
import { normalizeRecordName } from './record-name.js';

export { UNDECODABLE_OCTAL_ESCAPES, normalizeRecordName } from './record-name.js';

/** Keep this substring in sync with `RETRYABLE_ERROR_MESSAGE_PATTERNS`. */
export function isZoneDisabledForMutationError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('is marked disabled for mutation');
}

/**
 * `acceptReadSideKey` is only for a `drift --revert` desired side or an update's previous side,
 * never a deploy's desired side.
 */
export function declaresAcceleratedRecovery(
  properties: Record<string, unknown>,
  acceptReadSideKey = false
): boolean {
  const features = properties['HostedZoneFeatures'] as Record<string, unknown> | undefined;
  if (isTruthyCfnBoolean(features?.['EnableAcceleratedRecovery'])) return true;
  const legacyStatus = features?.['AcceleratedRecoveryStatus'];
  return (
    acceptReadSideKey &&
    features?.['EnableAcceleratedRecovery'] === undefined &&
    typeof legacyStatus === 'string' &&
    ACCELERATED_RECOVERY_ON_STATUSES.has(legacyStatus)
  );
}

/** Includes a failed DISABLE: the feature is still on. */
export const ACCELERATED_RECOVERY_ON_STATUSES: ReadonlySet<string> = new Set([
  'ENABLED',
  'ENABLING',
  'ENABLING_HOSTED_ZONE_LOCKED',
  'DISABLE_FAILED',
]);

export class HostedZoneNameNotFoundError extends ProvisioningError {
  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId?: string,
    cause?: Error
  ) {
    super(message, resourceType, logicalId, physicalId, cause);
    this.name = 'HostedZoneNameNotFoundError';
    // REQUIRED: the CdkdError constructor chain resets the prototype to ProvisioningError, which
    // breaks `instanceof` on this subclass.
    Object.setPrototypeOf(this, HostedZoneNameNotFoundError.prototype);
  }
}

/**
 * The name may contain `|`, so it spans first to last separator; anchor such a parse on the
 * recorded Name/Type before trusting it.
 */
export function parseRecordSetCompositeId(physicalId: string):
  | {
      hostedZoneId: string;
      name: string;
      type: string;
      nameCarriesSeparator: boolean;
    }
  | undefined {
  const firstPipe = physicalId.indexOf(COMPOSITE_ID_SEPARATOR);
  const lastPipe = physicalId.lastIndexOf(COMPOSITE_ID_SEPARATOR);
  if (firstPipe < 0 || lastPipe === firstPipe) return undefined;
  const hostedZoneId = physicalId.slice(0, firstPipe);
  const name = physicalId.slice(firstPipe + 1, lastPipe);
  const type = physicalId.slice(lastPipe + 1);
  if (!hostedZoneId || !name || !type) return undefined;
  return {
    hostedZoneId,
    name,
    type,
    nameCarriesSeparator: name.includes(COMPOSITE_ID_SEPARATOR),
  };
}

export function recordSetCompositeId(hostedZoneId: unknown, name: unknown, type: unknown): string {
  return [hostedZoneId, name, type].map(String).join(COMPOSITE_ID_SEPARATOR);
}

export function isIntrinsicOnly(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || (keys[0] ?? '').startsWith('Fn::'));
}

/**
 * Do not narrow on an empty or all-intrinsic array (e.g. `[{Ref: 'AWS::NoValue'}]`): the zone may
 * be public.
 */
export function templateZoneVisibility(properties: Record<string, unknown>): boolean | undefined {
  const vpcs = properties['VPCs'];
  if (vpcs == null) return false;
  if (!Array.isArray(vpcs)) return undefined;
  const attachesAVpc = vpcs.some(
    (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && !isIntrinsicOnly(v)
  );
  return attachesAVpc ? true : undefined;
}

/**
 * Like CloudFormation, removing or emptying `VPCs` keeps the associations; Route 53 cannot make a
 * private zone public.
 */
export const VPCS_KEPT_ON_REMOVAL_NOTE =
  'A private hosted zone stays private and keeps at least one VPC; to change its associations, declare the VPCs you want and deploy.';

export function declaresNoVpcs(vpcs: unknown): boolean {
  return vpcs == null || (Array.isArray(vpcs) && vpcs.length === 0);
}

export function declaredVpcIds(vpcs: unknown): unknown[] {
  if (!Array.isArray(vpcs)) return [];
  return vpcs.map((vpc) => (vpc as Record<string, unknown> | null)?.['VPCId']);
}

export function sentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

export function isCnameConflictRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidChangeBatch' &&
    isAwsAuthoredFailure(error) &&
    // Match the WHOLE message: a refusal echoing a template value could quote this sentence, and
    // the verdict drives a delete-first.
    /^\[?RRSet of type CNAME with DNS name \S+ is not permitted as it conflicts with other records with the same DNS name in zone \S+\]?$/.test(
      error.message
    )
  );
}

/** `isRecreateRetryableError` matches this text; removing it stops the delete-then-re-create retry. */
export const CNAME_CONFLICT_COLLISION_NOTE =
  ' (a record with the same DNS name already exists in the hosted zone)';

/** False when the recorded side is unreadable or redacted: deleting by such an identity is a guess. */
export function recordIdentityChanged(
  previous: Record<string, unknown>,
  desired: Record<string, unknown>
): boolean {
  const comparable = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && !value.includes('{{resolve:');
  const prevName = previous['Name'];
  const prevType = previous['Type'];
  const name = desired['Name'];
  const type = desired['Type'];
  if (!comparable(prevName) || !comparable(prevType)) return false;
  if (!comparable(name) || !comparable(type)) return false;
  if (normalizeRecordName(prevName) !== normalizeRecordName(name)) return true;
  if (prevType !== type) return true;
  const prevSetIdentifier = previous['SetIdentifier'];
  const setIdentifier = desired['SetIdentifier'];
  if (prevSetIdentifier === setIdentifier) return false;
  if (prevSetIdentifier === undefined) return comparable(setIdentifier);
  if (setIdentifier === undefined) return comparable(prevSetIdentifier);
  return comparable(prevSetIdentifier) && comparable(setIdentifier);
}

/**
 * Show only a plain name: a pasted shell command expands `$( )` inside double quotes. Octal
 * escapes are safe there.
 */
export function zoneNameShown(name: string): string {
  return isPlainImportValue(name.replace(/\\[0-7]{3}/g, 'x')) ? `"${name}"` : VALUE_NOT_SHOWN;
}

export function bareHostedZoneId(id: string): string {
  return id.replace(/^\/hostedzone\//, '');
}

export function zoneReferenceChanged(
  previous: Record<string, unknown>,
  desired: Record<string, unknown>
): boolean {
  return (
    JSON.stringify([previous['HostedZoneId'] ?? null, previous['HostedZoneName'] ?? null]) !==
    JSON.stringify([desired['HostedZoneId'] ?? null, desired['HostedZoneName'] ?? null])
  );
}

/**
 * Throw rather than skip if unresolvable; resolving the desired side would compare the new zone
 * with itself.
 */
export async function recordedZoneForSwitch(
  provider: Route53Provider,
  recordedZone: Record<string, unknown>,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  noun: string
): Promise<string> {
  const zoneSwitchRefusalError = (why: string, cause?: Error) =>
    new ProvisioningError(
      `${noun} ${logicalId}: the template changes its hosted zone reference, and cdkd ` +
        `cannot confirm the new reference names the zone the record was recorded in ` +
        `(${why}). Keep the zone key the record already uses.`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
  if (
    isRedactedRecordedValue(recordedZone['HostedZoneId']) ||
    isRedactedRecordedValue(recordedZone['HostedZoneName'])
  ) {
    throw zoneSwitchRefusalError('the recorded zone is redacted');
  }
  try {
    return await provider.resolveHostedZoneId(recordedZone, logicalId, resourceType, physicalId, {
      requireUnambiguousZoneName: true,
    });
  } catch (error) {
    throw zoneSwitchRefusalError(
      'the recorded zone could not be resolved',
      error instanceof Error ? error : undefined
    );
  }
}

/**
 * CloudFormation needs the exact lowercase, dot-terminated zone name; state replays and drift
 * readbacks only warn.
 * cfn-verdict: route53-hosted-zone-name-spelling (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function refuseCfnUnresolvableZoneName(
  provider: Route53Provider,
  value: unknown,
  noun: string,
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  stateBorne: boolean
): void {
  if (typeof value !== 'string' || value === '') return;
  if (value.endsWith('.') && value === value.toLowerCase()) return;
  const message =
    `${noun} ${logicalId}: HostedZoneName ${zoneNameShown(value)} is not the zone's exact ` +
    `name; CloudFormation resolves only the zone's lower-case name with its trailing dot, ` +
    `and fails this one`;
  if (stateBorne) {
    provider.logger.warn(safeMsg`${message}. Resolving it anyway for this state replay.`);
    return;
  }
  throw new ProvisioningError(message, resourceType, logicalId, physicalId);
}

/**
 * Create and template-path update only, so AWS refuses the conflict; on a DELETE it would fail the
 * delete.
 */
export function withTemplateAliasConflicts(
  recordSet: ResourceRecordSet,
  properties: Record<string, unknown>
): ResourceRecordSet {
  if (!recordSet.AliasTarget) return recordSet;
  const ttl = properties['TTL'];
  const records = properties['ResourceRecords'];
  const declaresTtl = ttl !== undefined && ttl !== null;
  const declaresRecords = Array.isArray(records) && records.length > 0;
  if (!declaresTtl && !declaresRecords) return recordSet;
  return {
    ...recordSet,
    ...(declaresTtl && { TTL: Number(ttl) }),
    ...(declaresRecords && {
      ResourceRecords: records.map((r) =>
        typeof r === 'string' ? { Value: r } : (r as { Value: string })
      ),
    }),
  };
}

/**
 * A revert bag overlays recorded values on the live ones, so it may hold both modes; keep the one
 * the live record does not have.
 */
export function revertedRecordMode(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const isAlias = (bag: Record<string, unknown>): boolean => bag['AliasTarget'] != null;
  const isSimple = (bag: Record<string, unknown>): boolean =>
    bag['ResourceRecords'] != null || bag['TTL'] != null;
  if (!isAlias(properties) || !isSimple(properties)) return properties;
  if (isAlias(previousProperties) && !isSimple(previousProperties)) {
    const { AliasTarget: _alias, ...simple } = properties;
    return simple;
  }
  if (isSimple(previousProperties) && !isAlias(previousProperties)) {
    const { TTL: _ttl, ResourceRecords: _records, ...alias } = properties;
    return alias;
  }
  return properties;
}

export function isMatchableSetIdentifier(value: unknown): boolean {
  return typeof value === 'string' && !value.includes('{{resolve:');
}
