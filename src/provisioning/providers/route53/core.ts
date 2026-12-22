import type { Route53Provider } from '../route53-provider.js';
import { Route53Client, GetHostedZoneCommand } from '@aws-sdk/client-route-53';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { markNotGone } from '../../not-gone.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { DeleteContext } from '../../region-check.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  hostedZoneCreatePreflight,
  recordSetCreatePreflight,
  recordSetGroupCreatePreflight,
} from './create-preflight.js';
import {
  HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE,
  readHostedZoneChangeHistory,
} from './change-history.js';

/**
 * AWS error text (may hold ARNs or secrets) stays out of the thrown message. `build` must pass
 * `error` as cause and be side-effect free: it runs twice.
 */
export function wrapCaughtError(
  this: Route53Provider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${m(failure.summary)}${relay}${recordSetProtectionNote(error)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

function recordSetProtectionNote(error: unknown): string {
  if (!(error instanceof Error)) return '';
  if (
    error.name === 'InvalidChangeBatch' &&
    /is protected and cannot be changed/.test(error.message)
  ) {
    return ' The record set has a Route 53 resource record set protection; remove it with DeleteResourceRecordSetProtections and re-run (--remove-protection does not, as no template property declares it).';
  }
  if (
    error.name === 'HostedZoneInUse' &&
    /has resource record set protections/.test(error.message)
  ) {
    return ' The hosted zone has Route 53 resource record set protections; remove them with DeleteResourceRecordSetProtections and re-run (--remove-protection does not, as no template property declares them).';
  }
  return '';
}

/**
 * Delete classifiers read `NotFound` in a message as already deleted; another object's not-found
 * must be marked markNotGone.
 */
export function wrapDeleteError(
  this: Route53Provider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const thrown = this.wrapCaughtError(mask, error, build);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export function warnFailureText(
  this: Route53Provider,
  head: string,
  error: unknown,
  mask: ((text: string) => string) | undefined
): string {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return `${m(failure.detail)}.`;
  this.logger.debug(m(`${head}${m(failure.detail)}`));
  return m(failure.summary);
}

export function getClient(this: Route53Provider): Route53Client {
  if (!this.route53Client) {
    this.route53Client = new Route53Client({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.route53Client;
}

export function refuseCreate(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      hostedZoneCreatePreflight.call(
        this,
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets,
        context
      );
      return;
    case 'AWS::Route53::RecordSet':
      recordSetCreatePreflight.call(
        this,
        logicalId,
        resourceType,
        properties,
        context?.replayingState === true
      );
      return;
    case 'AWS::Route53::RecordSetGroup':
      recordSetGroupCreatePreflight.call(
        this,
        logicalId,
        resourceType,
        properties,
        context?.replayingState === true
      );
      return;
    default:
      return;
  }
}

export async function create(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.createHostedZone(
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets,
        context
      );
    case 'AWS::Route53::RecordSet':
      return this.createRecordSet(
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets,
        context?.replayingState === true
      );
    case 'AWS::Route53::RecordSetGroup':
      return this.createRecordSetGroup(
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets,
        context?.replayingState === true
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.updateHostedZone(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets,
        context
      );
    case 'AWS::Route53::RecordSet':
      return this.updateRecordSet(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    case 'AWS::Route53::RecordSetGroup':
      return this.updateRecordSetGroup(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.deleteHostedZone(logicalId, physicalId, resourceType, context);
    case 'AWS::Route53::RecordSet':
      return this.deleteRecordSet(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::Route53::RecordSetGroup':
      return this.deleteRecordSetGroup(logicalId, physicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function getAttribute(
  this: Route53Provider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.getHostedZoneAttribute(physicalId, attributeName);
    default:
      return undefined;
  }
}

export async function getHostedZoneAttribute(
  this: Route53Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  switch (attributeName) {
    case 'Id':
      return physicalId;
    case 'NameServers': {
      const response = await this.getClient().send(new GetHostedZoneCommand({ Id: physicalId }));
      return response.DelegationSet?.NameServers ?? [];
    }
    case HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE:
      return readHostedZoneChangeHistory(this.getClient(), physicalId);
    default:
      return undefined;
  }
}
