import type { Route53Provider } from '../route53-provider.js';
import { ListHostedZonesByNameCommand } from '@aws-sdk/client-route-53';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRedactedCause } from '../../../deployment/retryable-errors.js';
import {
  canonicalizeRoute53QueryName as canonicalizeQueryName,
  logicalIdShown,
} from '../../composite-id.js';
import {
  HostedZoneNameNotFoundError,
  parseRecordSetCompositeId,
  normalizeRecordName,
  zoneNameShown,
} from './shared.js';
import { templateHostedZoneId } from './create-preflight.js';

export async function resolveHostedZoneId(
  this: Route53Provider,
  properties: Record<string, unknown>,
  logicalId: string,
  resourceType: string,
  physicalId?: string,
  options?: {
    requireUnambiguousZoneName?: boolean;
    requirePrivateZone?: boolean | undefined;
    subject?: { noun: string; remedy: string };
  }
): Promise<string> {
  const subject = options?.subject ?? {
    noun: 'record set',
    remedy:
      "set HostedZoneId explicitly, or pass the '<zoneId>|<name>|<type>' composite via --resource",
  };
  const hostedZoneId = templateHostedZoneId(
    properties,
    logicalId,
    resourceType,
    physicalId,
    subject.noun
  );
  if (hostedZoneId !== undefined) return hostedZoneId;

  let lookupErrorMessage: string | undefined;
  let lookupErrorCause: Error | undefined;
  let lookupErrorShown: string | undefined;
  let lookupErrorRedacted = false;
  let lookupFailed = false;

  const narrowing = options?.requirePrivateZone !== undefined;

  const hostedZoneName = properties['HostedZoneName'];
  if (typeof hostedZoneName === 'string' && hostedZoneName) {
    let matched: {
      Id?: string | undefined;
      Name?: string | undefined;
      Config?: { PrivateZone?: boolean | undefined } | undefined;
    }[] = [];
    // True only when an empty result PROVES the zone is gone; it lets delete drop the state row.
    let absenceIsSound = false;
    try {
      const response = await this.getClient().send(
        new ListHostedZonesByNameCommand({
          // DNSName is the start key of AWS's ordering, not a filter: unencoded or mixed case can
          // make an existing zone read as absent.
          DNSName: canonicalizeQueryName(hostedZoneName),
          // More than 1: a public and a private zone can share a name.
          MaxItems: 5,
        })
      );
      const zones = response.HostedZones ?? [];
      const normalizedName = normalizeRecordName(hostedZoneName);
      matched = zones.filter((z) => normalizeRecordName(z.Name ?? '') === normalizedName);
      if (narrowing) {
        matched = matched.filter(
          (z) => (z.Config?.PrivateZone ?? false) === options?.requirePrivateZone
        );
      }
      // A sound negative needs a different name on the page or no truncation: narrowing can empty
      // a page of same-named zones while more follow.
      const sawLaterName = zones.some((z) => normalizeRecordName(z.Name ?? '') !== normalizedName);
      absenceIsSound =
        !hostedZoneName.includes('\\') &&
        (narrowing
          ? sawLaterName || response.IsTruncated !== true
          : zones.length > 0 || response.IsTruncated !== true);
    } catch (error) {
      lookupFailed = true;
      // The thrown message is persisted to deployments/*.jsonl, so it shows only the class of an
      // AWS-authored failure.
      const failure = describeAwsFailure(error);
      lookupErrorMessage = failure.detail;
      lookupErrorCause = error instanceof Error ? error : undefined;
      lookupErrorRedacted = error instanceof Error && failure.redacted;
      lookupErrorShown = failure.redacted ? failure.summary : failure.detail;
      const lookupHead = `Failed to resolve HostedZoneName "${hostedZoneName}" for ${logicalId}: `;
      this.logger.warn(`${lookupHead}${this.warnFailureText(lookupHead, error, undefined)}`);
    }

    if (matched.length > 1 && options?.requireUnambiguousZoneName) {
      const cause = narrowing ? '' : ' (split-horizon public/private DNS)';
      throw new ProvisioningError(
        `HostedZoneName ${zoneNameShown(hostedZoneName)} matches ${matched.length} hosted zones ` +
          `for ${logicalIdShown(logicalId)}${cause}. Refusing to guess which one is meant — ${subject.remedy}.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const matchedZone = matched[0];
    if (matchedZone?.Id) {
      return matchedZone.Id.replace('/hostedzone/', '');
    }

    if (absenceIsSound) {
      const visibility =
        options?.requirePrivateZone === undefined
          ? ''
          : options.requirePrivateZone
            ? 'private '
            : 'public ';
      throw new HostedZoneNameNotFoundError(
        `HostedZoneName "${hostedZoneName}" matches no ${visibility}hosted zone ` +
          `in this account/region for ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  const unresolved = new ProvisioningError(
    lookupErrorMessage
      ? `Could not resolve HostedZoneName "${String(hostedZoneName)}" for ${subject.noun} ` +
          `${logicalId}: ${lookupErrorShown}`
      : `Could not determine whether HostedZoneName ${zoneNameShown(String(hostedZoneName))} ` +
          `exists for ${subject.noun} ${logicalIdShown(logicalId)} — the hosted-zone listing ended ` +
          `before the name could be resolved either way, so cdkd will not assume it is absent. ` +
          `${subject.remedy}.`,
    resourceType,
    logicalId,
    physicalId,
    lookupErrorCause
  );
  if (lookupFailed) {
    Object.defineProperty(unresolved, HOSTED_ZONE_LOOKUP_FAILED, { value: true });
  }
  throw lookupErrorMessage && lookupErrorRedacted ? markRedactedCause(unresolved) : unresolved;
}

/** Registry key also read by record-set-group.ts. */
const HOSTED_ZONE_LOOKUP_FAILED = Symbol.for('cdkd.route53.hostedZoneLookupFailed');

function isHostedZoneLookupFailure(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as Record<symbol, unknown>)[HOSTED_ZONE_LOOKUP_FAILED] === true
  );
}

export async function resolveRecordSetIdentity(
  this: Route53Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  options?: { requireUnambiguousZoneName?: boolean }
): Promise<{ hostedZoneId: string; name: string; type: string } | undefined> {
  // Three segments do not prove a composite id, so cross-check the template; never trust a
  // `|`-carrying name without properties.
  const composite = parseRecordSetCompositeId(physicalId);
  if (
    composite &&
    (properties
      ? this.compositeAgreesWithTemplate(composite, properties)
      : !composite.nameCarriesSeparator)
  ) {
    return composite;
  }
  if (!properties) return undefined;

  const name = typeof properties['Name'] === 'string' ? properties['Name'] : physicalId;
  const type = properties['Type'];
  if (!name || typeof type !== 'string' || !type) return undefined;

  try {
    const hostedZoneId = await this.resolveHostedZoneId(
      properties,
      'RecordSet',
      'AWS::Route53::RecordSet',
      physicalId,
      options
    );
    return { hostedZoneId, name, type };
  } catch (err) {
    if (!(err instanceof ProvisioningError) || isHostedZoneLookupFailure(err)) {
      throw err;
    }
    this.logger.debug(
      `Cannot resolve record-set identity for '${physicalId}': ${describeAwsFailure(err).detail}`
    );
    return undefined;
  }
}
