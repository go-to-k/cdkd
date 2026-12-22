import type { ELBv2Provider } from '../elbv2-provider.js';
import {
  CreateLoadBalancerCommand,
  DeleteLoadBalancerCommand,
  DescribeLoadBalancersCommand,
  waitUntilLoadBalancerAvailable,
  DescribeLoadBalancerAttributesCommand,
  ModifyLoadBalancerAttributesCommand,
  SetSecurityGroupsCommand,
  ModifyCapacityReservationCommand,
  DescribeCapacityReservationCommand,
  type Tag,
  type LoadBalancerSchemeEnum,
  type LoadBalancerTypeEnum,
  type IpAddressType,
  type EnablePrefixForIpv6SourceNatEnum,
  type EnforceSecurityGroupInboundRulesOnPrivateLinkTrafficEnum,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isTruthyCfnBoolean } from '../../data-delete-intent.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import type { ResourceCreateResult, SecretMasker, CreateContext } from '../../../types/resource.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  type ProtectionFlipRecord,
} from '../deletion-protection-compensation.js';
import {
  hasErrorName,
  nameHeldBefore,
  skippedCleanupText,
  type NameHeldBefore,
} from '../create-ownership.js';
import {
  sentElbv2Name,
  answeredHeld,
  capacityReservationDelays,
  loadBalancerAttributes,
  loadBalancerProtectionSite,
} from './shared.js';
import { sdkWaitPolls, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import {
  continueAfterDeadline,
  deadlineWaiterConfig,
} from '../../../deployment/resource-deadline.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old load
 * balancer.
 */
export function loadBalancerCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: Tag[] } {
  return { tags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
}

export async function createLoadBalancer(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating LoadBalancer ${logicalId}`);
  const { tags } = loadBalancerCreatePreflight(logicalId, resourceType, properties);

  let leftBehindArn: string | undefined;
  try {
    const lbName = sentElbv2Name(properties, logicalId);

    const lbAttributes = this.normalizeAttributes(properties['LoadBalancerAttributes']);
    const enforcePrivateLink = properties[
      'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic'
    ] as EnforceSecurityGroupInboundRulesOnPrivateLinkTrafficEnum | undefined;
    const minCapacity = properties['MinimumLoadBalancerCapacity'] as
      | { CapacityUnits?: number | string }
      | undefined;
    const waitForActive = process.env['CDKD_NO_WAIT'] !== 'true';
    const wiringDeclared =
      waitForActive ||
      lbAttributes.length > 0 ||
      enforcePrivateLink !== undefined ||
      minCapacity?.CapacityUnits !== undefined;
    const heldBefore: NameHeldBefore = wiringDeclared
      ? await nameHeldBefore(
          async () =>
            answeredHeld(
              (await this.getClient().send(new DescribeLoadBalancersCommand({ Names: [lbName] })))
                .LoadBalancers
            ),
          (error) => hasErrorName(error, ['LoadBalancerNotFoundException'])
        )
      : 'free';

    const ipv4IpamPoolId = properties['Ipv4IpamPoolId'] as string | undefined;
    const response = await this.getClient().send(
      new CreateLoadBalancerCommand({
        Name: lbName,
        Subnets: properties['Subnets'] as string[] | undefined,
        SubnetMappings: properties['SubnetMappings'] as
          | Array<{ SubnetId: string; AllocationId?: string; PrivateIPv4Address?: string }>
          | undefined,
        SecurityGroups: properties['SecurityGroups'] as string[] | undefined,
        Scheme: properties['Scheme'] as LoadBalancerSchemeEnum | undefined,
        Type: properties['Type'] as LoadBalancerTypeEnum | undefined,
        IpAddressType: properties['IpAddressType'] as IpAddressType | undefined,
        EnablePrefixForIpv6SourceNat: properties['EnablePrefixForIpv6SourceNat'] as
          | EnablePrefixForIpv6SourceNatEnum
          | undefined,
        ...(ipv4IpamPoolId !== undefined && { IpamPools: { Ipv4IpamPoolId: ipv4IpamPoolId } }),
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    const lb = response.LoadBalancers?.[0];
    if (!lb || !lb.LoadBalancerArn) {
      throw new Error('CreateLoadBalancer did not return LoadBalancer ARN');
    }
    const lbArn = lb.LoadBalancerArn;

    this.logger.debug(`Successfully created LoadBalancer ${logicalId}: ${lbArn}`);
    if (heldBefore === 'free') reportCreatedResource(logicalId, resourceType, lbArn);

    try {
      // Keep the waiter inside the cleanup try: a timeout must not leave a load balancer outside
      // state.
      if (waitForActive) {
        this.logger.debug(`Waiting for LoadBalancer ${logicalId} to reach active state...`);
        await waitUntilLoadBalancerAvailable(
          deadlineWaiterConfig({
            client: this.getClient(),
            maxWaitTime: sdkWaiterSeconds(
              'AWS::ElasticLoadBalancingV2::LoadBalancer',
              600 * 1000,
              5
            ),
            minDelay: 5,
            maxDelay: 10,
          }),
          { LoadBalancerArns: [lbArn] }
        );
        this.logger.debug(`LoadBalancer ${logicalId} is active`);
      } else {
        this.logger.debug(
          `LoadBalancer ${logicalId} created (skipping active-state wait per --no-wait)`
        );
        deferReadiness(logicalId, resourceType, lbArn, (signal) =>
          waitUntilLoadBalancerAvailable(
            deadlineWaiterConfig(
              {
                client: this.getClient(),
                maxWaitTime: sdkWaiterSeconds(
                  'AWS::ElasticLoadBalancingV2::LoadBalancer',
                  600 * 1000,
                  5
                ),
                minDelay: 5,
                maxDelay: 10,
              },
              signal
            ),
            { LoadBalancerArns: [lbArn] }
          )
        );
      }

      if (lbAttributes.length > 0) {
        await this.getClient().send(
          new ModifyLoadBalancerAttributesCommand({
            LoadBalancerArn: lbArn,
            Attributes: lbAttributes,
          })
        );
        this.logger.debug(
          `Applied ${lbAttributes.length} LoadBalancer attributes for ${logicalId}`
        );
      }

      if (enforcePrivateLink !== undefined) {
        await this.getClient().send(
          new SetSecurityGroupsCommand({
            LoadBalancerArn: lbArn,
            SecurityGroups: (properties['SecurityGroups'] as string[] | undefined) ?? [],
            EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: enforcePrivateLink,
          })
        );
        this.logger.debug(
          `Applied EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic=${maskerOrIdentity(
            maskSecrets
          )(String(enforcePrivateLink))} for ${logicalId}`
        );
      }

      if (minCapacity?.CapacityUnits !== undefined) {
        await this.getClient().send(
          new ModifyCapacityReservationCommand({
            LoadBalancerArn: lbArn,
            MinimumLoadBalancerCapacity: {
              CapacityUnits: Number(minCapacity.CapacityUnits),
            },
          })
        );
        this.logger.debug(
          `Requested capacity reservation of ${maskerOrIdentity(maskSecrets)(
            String(minCapacity.CapacityUnits)
          )} LCU for ${logicalId}`
        );
        if (
          isTruthyCfnBoolean(properties['EnableCapacityReservationProvisionStabilize']) &&
          process.env['CDKD_NO_WAIT'] !== 'true'
        ) {
          await this.waitForCapacityReservationProvisioned(lbArn, logicalId);
        }
      }
    } catch (innerError) {
      if (heldBefore !== 'free') {
        this.logger.warn(
          maskerOrIdentity(maskSecrets)(
            skippedCleanupText(
              heldBefore,
              `LoadBalancer ${logicalId} (${lbArn})`,
              pasteableAwsCommand(
                maskSecrets
              )`aws elbv2 delete-load-balancer --load-balancer-arn ${lbArn}`.render()
            )
          )
        );
      } else {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.getClient().send(new DeleteLoadBalancerCommand({ LoadBalancerArn: lbArn }));
            retractCreatedResource(logicalId, resourceType, lbArn);
            this.logger.debug(
              `Cleaned up partially-created LoadBalancer ${logicalId} (${lbArn}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          leftBehindArn = lbArn;
          const lbCleanupHead = `Failed to clean up partially-created LoadBalancer ${logicalId} (${lbArn}): `;
          this.logger.warn(
            `${lbCleanupHead}${this.cleanupFailureText(lbCleanupHead, cleanupError, maskSecrets)} Manual deletion may be required before the next deploy: ${pasteableAwsCommand(maskSecrets)`aws elbv2 delete-load-balancer --load-balancer-arn ${lbArn}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    return {
      physicalId: lbArn,
      attributes: loadBalancerAttributes(lb, lbArn),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create LoadBalancer ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (leftBehindArn !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindArn);
    }
    throw thrown;
  }
}

export async function waitForCapacityReservationProvisioned(
  this: ELBv2Provider,
  lbArn: string,
  logicalId: string
): Promise<void> {
  const intervalMs = 15_000;
  const maxAttempts = sdkWaitPolls('AWS::ElasticLoadBalancingV2::LoadBalancer', 40, intervalMs);
  this.logger.debug(`Waiting for capacity reservation of ${logicalId} to provision...`);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // A transient Describe failure counts as pending: throwing would make create cleanup delete a
    // healthy LB.
    let zones;
    try {
      const resp = await this.getClient().send(
        new DescribeCapacityReservationCommand({ LoadBalancerArn: lbArn })
      );
      zones = resp.CapacityReservationState ?? [];
    } catch (probeError) {
      this.logger.debug(
        `DescribeCapacityReservation for ${logicalId} failed transiently (attempt ${attempt + 1}/${maxAttempts}): ${describeAwsFailure(probeError).detail}`
      );
      await capacityReservationDelays.sleep(intervalMs);
      continue;
    }
    const failed = zones.find((z) => z.State?.Code === 'failed');
    if (failed) {
      const reason = describeAwsStatusReason(
        { message: failed.State?.Reason },
        'AWS reported no reason.'
      );
      if (reason.redacted) {
        this.logger.debug(safeMsg`Capacity reservation for ${logicalId} failure: ${reason.detail}`);
      }
      throw new Error(
        `Capacity reservation for ${logicalId} failed in ${failed.AvailabilityZone ?? 'an availability zone'}. ${reason.summary}`
      );
    }
    if (zones.length === 0 || zones.every((z) => z.State?.Code === 'provisioned')) {
      this.logger.debug(`Capacity reservation for ${logicalId} is provisioned`);
      return;
    }
    await capacityReservationDelays.sleep(intervalMs);
  }
  this.logger.warn(
    `Capacity reservation for ${logicalId} did not reach 'provisioned' within ${(maxAttempts * intervalMs) / 60000} minutes; continuing (provisioning completes asynchronously)`
  );
}

export async function deleteLoadBalancer(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => this.deleteLoadBalancerOnce(logicalId, physicalId, resourceType, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: loadBalancerProtectionSite(physicalId, context?.expectedRegion),
      reEnable: async () => {
        await this.getClient().send(
          new ModifyLoadBalancerAttributesCommand({
            LoadBalancerArn: physicalId,
            Attributes: [{ Key: 'deletion_protection.enabled', Value: 'true' }],
          })
        );
      },
    },
  });
}

export async function deleteLoadBalancerOnce(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting LoadBalancer ${logicalId}: ${physicalId}`);

  if (context?.removeProtection === true) {
    try {
      await observeThenDisableProtection({
        flip,
        logger: this.logger,
        physicalId,
        mask: context?.maskSecrets,
        guardName: 'deletion_protection.enabled',
        observe: async () => {
          const resp = await this.getClient().send(
            new DescribeLoadBalancerAttributesCommand({ LoadBalancerArn: physicalId })
          );
          return (resp.Attributes ?? []).some(
            (a) => a.Key === 'deletion_protection.enabled' && a.Value === 'true'
          );
        },
        disable: async () => {
          await this.getClient().send(
            new ModifyLoadBalancerAttributesCommand({
              LoadBalancerArn: physicalId,
              Attributes: [{ Key: 'deletion_protection.enabled', Value: 'false' }],
            })
          );
        },
      });
      this.logger.debug(
        `Disabled deletion_protection.enabled on LoadBalancer ${logicalId} before delete`
      );
    } catch (flipError) {
      if (!this.isNotFoundError(flipError)) {
        this.logger.debug(
          maskerOrIdentity(context?.maskSecrets)(
            `Could not disable deletion_protection.enabled on ${physicalId}: ${describeAwsFailure(flipError).detail}`
          )
        );
      }
    }
  }

  try {
    await this.getClient().send(new DeleteLoadBalancerCommand({ LoadBalancerArn: physicalId }));
    // AWS accepted the delete: a later failure must not re-enable deletion protection.
    flip.deleteAccepted = true;
    this.logger.debug(`Successfully deleted LoadBalancer ${logicalId}`);
  } catch (error) {
    if (this.isDeleteTargetGone(error, context, 'LoadBalancerNotFoundException')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logDeleteTargetGone(
        context,
        'Load balancer',
        physicalId,
        logicalId,
        `LoadBalancer ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete LoadBalancer ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // The wrap names the error class; a `*NotFound*` name here must not read as "already deleted".
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}
