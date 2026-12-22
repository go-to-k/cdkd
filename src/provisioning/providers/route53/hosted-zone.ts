import type { Route53Provider } from '../route53-provider.js';
import {
  CreateHostedZoneCommand,
  DeleteHostedZoneCommand,
  GetHostedZoneCommand,
  UpdateHostedZoneCommentCommand,
  UpdateHostedZoneFeaturesCommand,
  AssociateVPCWithHostedZoneCommand,
  ListHostedZonesByNameCommand,
  HostedZoneAlreadyExists,
  type CreateHostedZoneCommandInput,
  type CreateHostedZoneCommandOutput,
  type HostedZone,
  type ListHostedZonesByNameCommandOutput,
  type VPCRegion,
} from '@aws-sdk/client-route-53';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { createMaskedLogSinks, maskerOrIdentity } from '../../masked-retry-logger.js';
import { readConfigString } from '../../config-shape.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { canonicalizeRoute53QueryName as canonicalizeQueryName } from '../../composite-id.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  declaresAcceleratedRecovery,
  VPCS_KEPT_ON_REMOVAL_NOTE,
  declaresNoVpcs,
} from './shared.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import { hostedZoneCreatePreflight, wrapHostedZoneCreateError } from './create-preflight.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

export async function createHostedZone(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Route 53 hosted zone ${logicalId}`);

  const { name, delegationSetId, createComment } = hostedZoneCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    mask,
    context
  );

  // Set once the zone is created or adopted. No later failure is this zone's name collision (it is
  // an auxiliary call's or cdkd's own), so mark every one.
  let zoneCreated = false;
  let createdZoneId: string | undefined;
  let zoneRolledBack = false;
  try {
    const vpcs = properties['VPCs'] as Array<Record<string, unknown>> | undefined;
    // CreateHostedZone takes only one VPC; the rest are associated afterwards.
    const firstVpc = vpcs && vpcs.length > 0 ? vpcs[0] : undefined;

    // CallerReference is Route 53's idempotency key: keep it stable across retries, or a retry
    // creates a second zone.
    const callerReferenceToken = acquireIdempotencyToken({
      scope: 'CreateHostedZone',
      logicalId,
      maxLength: 128,
    });

    const response = await this.createOrAdoptHostedZone(
      {
        Name: name,
        CallerReference: callerReferenceToken.value,
        ...(delegationSetId !== undefined ? { DelegationSetId: delegationSetId } : {}),
        ...(createComment !== ''
          ? {
              HostedZoneConfig: {
                Comment: createComment,
                ...(firstVpc ? { PrivateZone: true } : {}),
              },
            }
          : firstVpc
            ? { HostedZoneConfig: { PrivateZone: true } }
            : {}),
        ...(firstVpc
          ? {
              VPC: {
                VPCId: firstVpc['VPCId'] as string,
                VPCRegion: firstVpc['VPCRegion'] as VPCRegion | undefined,
              },
            }
          : {}),
      },
      mask
    );
    zoneCreated = true;

    const hostedZone = response.HostedZone;
    if (!hostedZone?.Id) {
      throw new Error('CreateHostedZone did not return HostedZone.Id');
    }

    const zoneId = hostedZone.Id.replace('/hostedzone/', '');
    createdZoneId = zoneId;
    reportCreatedResource(logicalId, resourceType, zoneId);

    const changeIds: Array<string | undefined> = [changeIdOf(response)];

    if (vpcs && vpcs.length > 1) {
      for (let i = 1; i < vpcs.length; i++) {
        const additionalVpc = vpcs[i]!;
        this.logger.debug(
          `Associating additional VPC ${String(additionalVpc['VPCId'])} with hosted zone ${zoneId}`
        );
        throwIfDeadlineExpired();
        const associated = await this.getClient().send(
          new AssociateVPCWithHostedZoneCommand({
            HostedZoneId: zoneId,
            VPC: {
              VPCId: additionalVpc['VPCId'] as string,
              VPCRegion: additionalVpc['VPCRegion'] as VPCRegion | undefined,
            },
          })
        );
        changeIds.push(changeIdOf(associated));
      }
    }

    await this.applyHostedZoneTags(zoneId, properties, logicalId, undefined, mask);

    await this.applyQueryLoggingConfig(zoneId, properties, logicalId, undefined, mask);

    // Roll back the zone on failure, or it is orphaned on AWS and the next deploy collides.
    if (declaresAcceleratedRecovery(properties)) {
      try {
        await this.getClient().send(
          new UpdateHostedZoneFeaturesCommand({
            HostedZoneId: zoneId,
            EnableAcceleratedRecovery: true,
          })
        );
      } catch (uhfError) {
        this.logger.error(
          `UpdateHostedZoneFeatures failed for ${zoneId} after CreateHostedZone — rolling back the hosted zone to keep deploy retry idempotent`
        );
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            // AWS rejects DeleteHostedZone while a query logging config is attached.
            await this.deleteQueryLoggingConfigForZone(zoneId, logicalId);
            await this.getClient().send(new DeleteHostedZoneCommand({ Id: zoneId }));
            zoneRolledBack = true;
            retractCreatedResource(logicalId, resourceType, zoneId);
            // Release only after the delete succeeds: a retry without the caller reference would
            // create a second zone beside the orphan.
            callerReferenceToken.release();
          });
        } catch (deleteError) {
          const head = `Best-effort rollback DeleteHostedZone for ${zoneId} also failed: `;
          const m = maskerOrIdentity(mask);
          this.logger.warn(
            m(
              `${head}${this.warnFailureText(head, deleteError, mask)} The operator may need to clean up the orphan zone.`
            )
          );
        }
        const cause = uhfError instanceof Error ? uhfError : undefined;
        markAuxiliaryFailure(uhfError, logicalId);
        throw this.wrapCaughtError(
          mask,
          uhfError,
          (text) =>
            new ProvisioningError(
              `Failed to enable Accelerated Recovery on hosted zone ${logicalId} (${zoneId}): ${text}`,
              resourceType,
              logicalId,
              zoneId,
              cause
            )
        );
      }
      // Route 53 refuses record changes until ENABLED. Kept outside the rollback: a zone
      // mid-enable cannot be deleted.
      await this.waitForAcceleratedRecoveryFeatureSettled(
        zoneId,
        logicalId,
        resourceType,
        true,
        true
      );
    }

    if (process.env['CDKD_FULL_WAIT'] === 'true') {
      const log = createMaskedLogSinks(this.logger, mask);
      for (const changeId of changeIds) {
        await waitForRoute53ChangeInsync(
          this.getClient(),
          changeId,
          `hosted zone ${logicalId}`,
          log
        );
      }
    }

    const nameServers = response.DelegationSet?.NameServers ?? [];

    this.logger.debug(`Successfully created hosted zone ${logicalId}: ${zoneId}`);

    callerReferenceToken.release();
    return {
      physicalId: zoneId,
      attributes: {
        Id: zoneId,
        NameServers: nameServers,
      },
    };
  } catch (error) {
    // Mark before wrapping: the Accelerated Recovery arm's own ProvisioningError must carry the
    // mark too.
    if (zoneCreated) markAuxiliaryFailure(error, logicalId);
    const thrown = wrapHostedZoneCreateError(this, mask, error, logicalId, resourceType);
    if (createdZoneId !== undefined && !zoneRolledBack) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdZoneId);
    }
    throw thrown;
  }
}

/** GetHostedZone follows the name lookup because only it returns DelegationSet.NameServers. */
export async function createOrAdoptHostedZone(
  this: Route53Provider,
  input: CreateHostedZoneCommandInput,
  mask?: (text: string) => string
): Promise<
  Partial<Pick<CreateHostedZoneCommandOutput, 'HostedZone' | 'DelegationSet' | 'ChangeInfo'>>
> {
  try {
    return await this.getClient().send(new CreateHostedZoneCommand(input));
  } catch (error) {
    // Check the name too: a duplicate SDK copy in the tree breaks `instanceof`.
    const isAlreadyExists =
      error instanceof HostedZoneAlreadyExists ||
      (error as { name?: string } | undefined)?.name === 'HostedZoneAlreadyExists';
    if (!isAlreadyExists) {
      throw error;
    }
    // A failed lookup must not replace the original collision error.
    let adopted: HostedZone | undefined;
    try {
      adopted = await this.findHostedZoneByCallerReference(input.Name!, input.CallerReference!);
    } catch (lookupError) {
      const head = `CreateHostedZone for ${input.Name} was refused as already-existing, and the lookup that would have adopted the existing zone failed: `;
      this.logger.warn(
        maskerOrIdentity(mask)(
          `${head}${this.warnFailureText(head, lookupError, mask)} Reporting the original error.`
        )
      );
      throw error;
    }
    if (!adopted?.Id) {
      throw error;
    }
    this.logger.warn(
      `CreateHostedZone for ${input.Name} was replayed after a lost response; adopting the hosted zone ${adopted.Id} the previous attempt already created instead of creating a second one`
    );
    try {
      const described = await this.getClient().send(new GetHostedZoneCommand({ Id: adopted.Id }));
      return {
        HostedZone: described.HostedZone ?? adopted,
        ...(described.DelegationSet ? { DelegationSet: described.DelegationSet } : {}),
      };
    } catch (describeError) {
      const head = `Adopted hosted zone ${adopted.Id} but could not read it back: `;
      this.logger.warn(
        maskerOrIdentity(mask)(
          `${head}${this.warnFailureText(head, describeError, mask)} Reporting the original error rather than returning a zone with no NameServers.`
        )
      );
      throw error;
    }
  }
}

export async function findHostedZoneByCallerReference(
  this: Route53Provider,
  dnsName: string,
  callerReference: string
): Promise<HostedZone | undefined> {
  const wanted = canonicalizeQueryName(dnsName);
  let marker: { DNSName?: string; HostedZoneId?: string } | undefined = { DNSName: wanted };
  while (marker) {
    const page: ListHostedZonesByNameCommandOutput = await this.getClient().send(
      new ListHostedZonesByNameCommand({
        DNSName: marker.DNSName,
        ...(marker.HostedZoneId ? { HostedZoneId: marker.HostedZoneId } : {}),
      })
    );
    for (const zone of page.HostedZones ?? []) {
      if (canonicalizeQueryName(zone.Name ?? '') !== wanted) {
        return undefined;
      }
      if (zone.CallerReference === callerReference) {
        return zone;
      }
    }
    marker =
      page.IsTruncated && page.NextDNSName
        ? {
            DNSName: page.NextDNSName,
            ...(page.NextHostedZoneId ? { HostedZoneId: page.NextHostedZoneId } : {}),
          }
        : undefined;
  }
  return undefined;
}

export async function updateHostedZone(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  context: UpdateContext | undefined
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Route 53 hosted zone ${logicalId}: ${physicalId}`);

  try {
    const hostedZoneConfig = properties['HostedZoneConfig'] as Record<string, unknown> | undefined;
    const comment = readConfigString(
      hostedZoneConfig,
      'Comment',
      '',
      'AWS::Route53::HostedZone HostedZoneConfig'
    );

    await this.getClient().send(
      new UpdateHostedZoneCommentCommand({
        Id: physicalId,
        Comment: comment,
      })
    );

    await this.applyHostedZoneTags(physicalId, properties, logicalId, previousProperties, mask);

    await this.applyQueryLoggingConfig(
      physicalId,
      properties,
      logicalId,
      previousProperties,
      mask,
      context?.markUnsettled
    );

    await this.syncVPCAssociations(
      physicalId,
      properties,
      logicalId,
      previousProperties,
      mask,
      context
    );

    // Compare effective booleans (absent = disabled); the previous side also accepts the read-side
    // key, which may have enabled the feature.
    const prevEnabled = declaresAcceleratedRecovery(previousProperties, true);
    const nextEnabled = declaresAcceleratedRecovery(
      properties,
      context?.desiredFromAwsReadback === true
    );
    if (prevEnabled !== nextEnabled) {
      await this.getClient().send(
        new UpdateHostedZoneFeaturesCommand({
          HostedZoneId: physicalId,
          EnableAcceleratedRecovery: nextEnabled,
        })
      );
      await this.waitForAcceleratedRecoveryFeatureSettled(
        physicalId,
        logicalId,
        resourceType,
        nextEnabled
      );
    }

    const getResponse = await this.getClient().send(new GetHostedZoneCommand({ Id: physicalId }));
    const nameServers = getResponse.DelegationSet?.NameServers ?? [];

    this.logger.debug(`Successfully updated hosted zone ${logicalId}`);

    // On drift --revert the previous side is an AWS readback, so a missing VPCs was not removed
    // from a template.
    if (
      context?.desiredFromAwsReadback !== true &&
      declaresNoVpcs(properties['VPCs']) &&
      ((Array.isArray(previousProperties['VPCs']) && previousProperties['VPCs'].length > 0) ||
        context?.unsettledProperties?.has('VPCs') === true)
    ) {
      this.logger.warn(
        context?.replayingState
          ? safeMsg`${logicalId} (AWS::Route53::HostedZone): VPCs is absent from the state being restored, so the rollback leaves the zone's VPC associations in place. ${VPCS_KEPT_ON_REMOVAL_NOTE}`
          : safeMsg`${logicalId} (AWS::Route53::HostedZone): VPCs was removed from the template, and the zone keeps its current VPC associations, as CloudFormation leaves them. ${VPCS_KEPT_ON_REMOVAL_NOTE}`
      );
    }

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Id: physicalId,
        NameServers: nameServers,
      },
    };
  } catch (error) {
    if (error instanceof CdkdError) {
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update hosted zone ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
