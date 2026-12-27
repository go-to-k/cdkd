import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked, logOperand, maskValueLeaves } from '../masking-display.js';
import { logTextOfLeaf, regionLogText } from '../masking.js';
import { markNonRetryable, markRedactedCause } from '../../retryable-errors.js';
import { injectiveKey } from '../../../state/record-keys.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../utils/ambient-client-defaults.js';
import { canonicalizeRegion, sameRegion } from '../../../utils/aws-partition.js';
import {
  type ResolverContext,
  cachedAvailabilityZones,
  effectiveAccountInfoRegion,
  isClientSafeRegion,
  quotedRender,
} from '../support.js';
import { SECRET_MASK } from '../../secret-redaction.js';
import { DescribeAvailabilityZonesCommand } from '@aws-sdk/client-ec2';
import { namedRequestMasks } from '../stack-output.js';
import { maskedOperands, taintComputedResult } from '../computed-taint.js';

export async function resolveGetAZs(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): Promise<string[]> {
  const resolvedValue = await resolver.resolveValue(value, context);
  // The zones are computed from the region: taint before they print, after the region's lines.
  const masked = maskedOperands(resolver, [{ node: value, value: resolvedValue }], context);

  let region: string;
  /**
   * Must query the named region's client: a foreign-region client silently returns an empty AZ
   * list.
   */
  let clientRegion: string | undefined;
  let loggedRegionText: string | undefined;
  if (typeof resolvedValue === 'string' && resolvedValue !== '') {
    // Security: the region picks the SDK endpoint, so a non-region sends a signed request to an
    // attacker host. Throw, never fall back.
    const requested = canonicalizeRegion(resolvedValue);
    if (!isClientSafeRegion(requested)) {
      // Mask the raw value before any transform: stripping or truncating breaks the needle match.
      throw markNonRetryable(
        new Error(
          // `the value` must lead the clause: a quoted value right after `: ` would run as a
          // command when pasted.
          `Fn::GetAZs: the value ${quotedRender(logOperand(resolver, logTextOfLeaf(resolver, resolvedValue, context) !== resolvedValue ? SECRET_MASK : resolvedValue, context, { render: 'plain' }).slice(0, 64), "'")} is not a valid AWS ` +
            `region name. A region is substituted into the AWS service hostname, so cdkd will ` +
            `not build a client from it.`
        )
      );
    }
    region = requested;
    clientRegion = requested;
    loggedRegionText = regionLogText(resolver, resolvedValue, context);
  } else {
    region = effectiveAccountInfoRegion(resolver.resolverRegion);
    clientRegion = resolver.explicitRegion;
  }

  // Read the key synchronously beside `clientsForRegion` so it matches the client's identity.
  // Never log it.
  const azCacheKey = injectiveKey(credentialFingerprint(ambientCredentialConfig()), region);
  const cached = cachedAvailabilityZones.get(azCacheKey);
  if (cached) {
    const shownRegion = logOperand(resolver, loggedRegionText ?? region, context);
    taintComputedResult(masked);
    resolver.logger.debug(
      `Resolved Fn::GetAZs from cache: ${shownRegion} resolved to ${logOperand(resolver, zonesLogText(resolver, cached, region, loggedRegionText, context), context, { structured: true })}`
    );
    return cached;
  }

  const ec2Client = resolver.clients.clientsForRegion(
    clientRegion,
    loggedRegionText === undefined ? undefined : displayMasked(resolver, loggedRegionText, context)
  ).ec2;

  // The try wraps only the call, so the empty-list refusal below is not rewrapped as a failed
  // describe.
  let azNames: string[];
  try {
    const response = await ec2Client.send(
      new DescribeAvailabilityZonesCommand({
        Filters: [
          {
            Name: 'region-name',
            Values: [region],
          },
          {
            Name: 'state',
            Values: ['available'],
          },
          {
            // Local and Wavelength Zones are returned for an opted-in account; Fn::GetAZs
            // returns Availability Zones only.
            Name: 'zone-type',
            Values: ['availability-zone'],
          },
        ],
      })
    );

    azNames = (response.AvailabilityZones || [])
      // A mock or emulator may ignore the `zone-type` filter; an absent ZoneType is kept.
      .filter((az) => az.ZoneType === undefined || az.ZoneType === 'availability-zone')
      .map((az) => az.ZoneName)
      .filter((name): name is string => name !== undefined)
      .sort();
  } catch (error) {
    // The positional mask keys on `region`, not the raw value: the SDK quotes the canonicalized
    // region as sent.
    const loggedRegion = logOperand(resolver, loggedRegionText ?? region, context, {
      render: 'plain',
    });
    const masks = namedRequestMasks(resolver, [[region, loggedRegion]], context);
    // Thrown messages are persisted and AWS errors can name the caller's ARN: AWS's text goes only
    // to debug and the `cause`, both masked, never the message.
    const failure = describeAwsFailure(error);
    const message = (text: string): string =>
      `Fn::GetAZs: failed to describe availability zones for region ` +
      `${quotedRender(loggedRegion, "'")}: ${masks.text(text)}`;
    if (!(error instanceof Error) || !failure.redacted) throw new Error(message(failure.detail));
    resolver.logger.debug(message(failure.detail));
    const masked = masks.error(error);
    const wrapped = new Error(
      message(failure.summary),
      masked instanceof Error ? { cause: masked } : undefined
    );
    throw masked instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  // Never cache an empty list (wrong endpoint or opt-in region): the module-global cache would
  // replay it.
  if (azNames.length === 0) {
    throw markNonRetryable(
      new Error(
        `Fn::GetAZs: no availability zones returned for region ` +
          `${quotedRender(logOperand(resolver, loggedRegionText ?? region, context, { render: 'plain' }), "'")}. Either the region ` +
          `is not enabled on this account (opt-in regions must be enabled before use), or the ` +
          `request was answered by a different region's endpoint.`
      )
    );
  }

  cachedAvailabilityZones.set(azCacheKey, azNames);
  const shownRegion = logOperand(resolver, loggedRegionText ?? region, context);
  taintComputedResult(masked);
  resolver.logger.debug(
    `Resolved Fn::GetAZs: ${shownRegion} resolved to ${logOperand(resolver, zonesLogText(resolver, azNames, region, loggedRegionText, context), context, { structured: true })}`
  );
  return azNames;
}

/** A zone name starts with its region, so one spelling a masked region masks the list. */
function zonesLogText(
  resolver: IntrinsicFunctionResolver,
  zones: readonly string[],
  region: string,
  loggedRegionText: string | undefined,
  context: ResolverContext
): string {
  const spellsMaskedRegion =
    loggedRegionText !== undefined &&
    !sameRegion(loggedRegionText, region) &&
    zones.some((zone) => sameRegion(zone.slice(0, region.length), region));
  return spellsMaskedRegion
    ? JSON.stringify(SECRET_MASK)
    : JSON.stringify(maskValueLeaves(resolver, zones, context));
}
