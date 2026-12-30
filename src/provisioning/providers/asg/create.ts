import type { ASGProvider } from '../asg-provider.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { waitForInService } from './instance-refresh.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreateAutoScalingGroupCommand,
  UpdateAutoScalingGroupCommand,
  EnableMetricsCollectionCommand,
  PutNotificationConfigurationCommand,
  type InstanceLifecyclePolicy,
} from '@aws-sdk/client-auto-scaling';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import type { ResourceCreateResult, CreateContext, SecretMasker } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  secretDerivedCause,
  listWhat,
  readLists,
  malformedKinds,
  itemsOf,
  zoneMembers,
  holdsAllKnownMetrics,
} from './shared.js';
import { launchTemplateRefusal } from './core.js';
import { forceDeleteGroup } from './delete.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * group.
 */
export function createPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext,
  warn?: (message: string) => void
): { lists: ReturnType<typeof readLists> } {
  if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') {
    throw new ProvisioningError(
      `Unsupported resource type: ${resourceType}`,
      resourceType,
      logicalId
    );
  }

  const launchTemplateProblem = launchTemplateRefusal(properties);
  if (launchTemplateProblem !== undefined) {
    const text = `${launchTemplateProblem} on AutoScalingGroup ${logicalId}`;
    if (context?.replayingState !== true) {
      throw markNonRetryable(
        new ProvisioningError(`${text} — the group was not created`, resourceType, logicalId)
      );
    }
    warn?.(safeMsg`${text}; the replayed create sends no LaunchTemplate.`);
  }

  const lists = readLists(
    {
      Tags: properties['Tags'],
      LoadBalancerNames: properties['LoadBalancerNames'],
      TargetGroupARNs: properties['TargetGroupARNs'],
      MetricsCollection: properties['MetricsCollection'],
      LifecycleHookSpecificationList: properties['LifecycleHookSpecificationList'],
      TrafficSources: properties['TrafficSources'],
      NotificationConfigurations: properties['NotificationConfigurations'],
    },
    'desired'
  );
  const malformedOnCreate = malformedKinds(lists);
  if (malformedOnCreate.length > 0) {
    throw markNonRetryable(
      new ProvisioningError(
        `${malformedOnCreate.join(' / ')} of AutoScalingGroup ${logicalId} is not a list of ` +
          `${malformedOnCreate.map(listWhat).join(' / ')}` +
          `${secretDerivedCause(malformedOnCreate, lists)} — the group was not created`,
        resourceType,
        logicalId
      )
    );
  }
  return { lists };
}

export async function create(
  this: ASGProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const startedAt = Date.now();
  const groupName =
    (properties['AutoScalingGroupName'] as string | undefined) ||
    generatedNameFor('AWS::AutoScaling::AutoScalingGroup', logicalId);

  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  debug(`Creating AutoScalingGroup ${logicalId}: ${maskSecrets(groupName)}`);

  const { lists } = createPreflight(logicalId, resourceType, properties, context, (message) =>
    this.logger.warn(message)
  );

  let survivorNote: string | undefined;
  try {
    const launchTemplate = this.buildLaunchTemplate(properties);
    const tags = this.buildTags(groupName, properties);
    const vpcZoneIdentifier = this.joinVpcZoneIdentifier(properties['VPCZoneIdentifier']);
    const createZones = zoneMembers(properties, context?.replayingState === true);

    const minSize = properties['MinSize'] != null ? Number(properties['MinSize']) : 0;
    const maxSize = properties['MaxSize'] != null ? Number(properties['MaxSize']) : minSize;

    await this.getCreateClient().send(
      new CreateAutoScalingGroupCommand({
        AutoScalingGroupName: groupName,
        MinSize: minSize,
        MaxSize: maxSize,
        ...(properties['DesiredCapacity'] != null && {
          DesiredCapacity: Number(properties['DesiredCapacity']),
        }),
        ...(launchTemplate && { LaunchTemplate: launchTemplate }),
        ...(properties['MixedInstancesPolicy'] !== undefined && {
          MixedInstancesPolicy: properties['MixedInstancesPolicy'] as never,
        }),
        ...(vpcZoneIdentifier !== undefined && { VPCZoneIdentifier: vpcZoneIdentifier }),
        ...(createZones.AvailabilityZones !== undefined && {
          AvailabilityZones: createZones.AvailabilityZones,
        }),
        ...(createZones.AvailabilityZoneIds !== undefined && {
          AvailabilityZoneIds: createZones.AvailabilityZoneIds,
        }),
        ...(properties['PlacementGroup'] !== undefined && {
          PlacementGroup: properties['PlacementGroup'] as string,
        }),
        ...(properties['InstanceLifecyclePolicy'] !== undefined && {
          InstanceLifecyclePolicy: properties['InstanceLifecyclePolicy'] as InstanceLifecyclePolicy,
        }),
        ...(properties['HealthCheckType'] !== undefined && {
          HealthCheckType: properties['HealthCheckType'] as string,
        }),
        ...(properties['HealthCheckGracePeriod'] != null && {
          HealthCheckGracePeriod: Number(properties['HealthCheckGracePeriod']),
        }),
        ...(properties['Cooldown'] != null && {
          DefaultCooldown: Number(properties['Cooldown']),
        }),
        ...(properties['DefaultCooldown'] != null && {
          DefaultCooldown: Number(properties['DefaultCooldown']),
        }),
        ...(properties['TerminationPolicies'] !== undefined && {
          TerminationPolicies: properties['TerminationPolicies'] as string[],
        }),
        ...(properties['NewInstancesProtectedFromScaleIn'] !== undefined && {
          NewInstancesProtectedFromScaleIn: properties[
            'NewInstancesProtectedFromScaleIn'
          ] as boolean,
        }),
        ...(properties['CapacityRebalance'] !== undefined && {
          CapacityRebalance: properties['CapacityRebalance'] as boolean,
        }),
        ...(properties['ServiceLinkedRoleARN'] !== undefined && {
          ServiceLinkedRoleARN: properties['ServiceLinkedRoleARN'] as string,
        }),
        ...(properties['MaxInstanceLifetime'] != null && {
          MaxInstanceLifetime: Number(properties['MaxInstanceLifetime']),
        }),
        ...(properties['LoadBalancerNames'] != null && {
          LoadBalancerNames: itemsOf(lists.LoadBalancerNames) as string[],
        }),
        ...(properties['TargetGroupARNs'] != null && {
          TargetGroupARNs: itemsOf(lists.TargetGroupARNs) as string[],
        }),
        ...(properties['Context'] !== undefined && {
          Context: properties['Context'] as string,
        }),
        ...(properties['DesiredCapacityType'] !== undefined && {
          DesiredCapacityType: properties['DesiredCapacityType'] as string,
        }),
        ...(properties['DefaultInstanceWarmup'] != null && {
          DefaultInstanceWarmup: Number(properties['DefaultInstanceWarmup']),
        }),
        ...(properties['LifecycleHookSpecificationList'] != null && {
          LifecycleHookSpecificationList: properties['LifecycleHookSpecificationList'] as never,
        }),
        ...(properties['TrafficSources'] != null && {
          TrafficSources: properties['TrafficSources'] as never,
        }),
        ...(properties['AvailabilityZoneDistribution'] !== undefined && {
          AvailabilityZoneDistribution: properties['AvailabilityZoneDistribution'] as never,
        }),
        ...(properties['AvailabilityZoneImpairmentPolicy'] !== undefined && {
          AvailabilityZoneImpairmentPolicy: properties['AvailabilityZoneImpairmentPolicy'] as never,
        }),
        ...(properties['SkipZonalShiftValidation'] !== undefined && {
          SkipZonalShiftValidation: properties['SkipZonalShiftValidation'] as boolean,
        }),
        ...(properties['CapacityReservationSpecification'] !== undefined && {
          CapacityReservationSpecification: properties['CapacityReservationSpecification'] as never,
        }),
        ...(properties['InstanceMaintenancePolicy'] !== undefined && {
          InstanceMaintenancePolicy: properties['InstanceMaintenancePolicy'] as never,
        }),
        ...(properties['DeletionProtection'] !== undefined && {
          DeletionProtection: properties['DeletionProtection'] as never,
        }),
        ...(tags.length > 0 && { Tags: tags }),
      })
    );
    let waitingInService = false;
    reportCreatedResource(logicalId, resourceType, groupName);

    // One call per entry: CDK renders one MetricsCollection entry per GroupMetrics, all 1Minute,
    // and each must be enabled.
    try {
      for (const entry of itemsOf(lists.MetricsCollection) as Array<{
        Granularity: string;
        Metrics?: string[] | null;
      }>) {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new EnableMetricsCollectionCommand({
            AutoScalingGroupName: groupName,
            Granularity: entry.Granularity,
            ...(entry.Metrics && entry.Metrics.length > 0 && !holdsAllKnownMetrics(entry.Metrics)
              ? { Metrics: entry.Metrics }
              : {}),
          })
        );
      }
      for (const entry of itemsOf(lists.NotificationConfigurations) as Array<{
        TopicARN: string;
        NotificationTypes?: string[] | null;
      }>) {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new PutNotificationConfigurationCommand({
            AutoScalingGroupName: groupName,
            TopicARN: entry.TopicARN,
            NotificationTypes: entry.NotificationTypes ?? [],
          })
        );
      }
      if (context?.awaitInService === true) {
        waitingInService = true;
        await waitForInService(this, groupName, logicalId, resourceType, maskSecrets, startedAt);
      }
    } catch (wiringError) {
      survivorNote = await continueAfterDeadline(() =>
        this.retireFailedCreate(groupName, logicalId, properties, maskSecrets, !waitingInService)
      );
      if (survivorNote === undefined) retractCreatedResource(logicalId, resourceType, groupName);
      throw markAuxiliaryFailure(wiringError, logicalId);
    }

    debug(`Successfully created AutoScalingGroup ${logicalId}: ${maskSecrets(groupName)}`);

    const created = await this.fetchCreatedGroup(groupName, maskSecrets);
    const arn = created?.AutoScalingGroupARN;
    const attributes: Record<string, unknown> = {};
    if (arn) attributes['Arn'] = arn;
    if (launchTemplate?.LaunchTemplateId) {
      attributes['LaunchTemplateID'] = launchTemplate.LaunchTemplateId;
    }
    return {
      physicalId: groupName,
      attributes,
      copyIdentity: identityTimestamp(created?.CreatedTime),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    // A failed retire is appended to the wiring error and non-retryable: a replay would only hit
    // "already exists" and drop the note.
    const failure = this.wrapCaughtError(
      maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create AutoScalingGroup ${logicalId}: ${text}` +
            (survivorNote === undefined ? '' : ` ${survivorNote}`),
          resourceType,
          logicalId,
          groupName,
          cause
        )
    );
    if (survivorNote === undefined) throw failure;
    markCreatedBeforeFailure(markNonRetryable(failure), logicalId, resourceType, groupName);
    throw failure;
  }
}

/**
 * Order: scale to 0, lift instance termination protection, ForceDelete. Never throws: the caller
 * re-throws the wiring error.
 */
export async function retireFailedCreate(
  this: ASGProvider,
  groupName: string,
  logicalId: string,
  properties: Record<string, unknown>,
  maskSecrets: SecretMasker,
  /**
   * false after an awaitInService timeout: waiting again could outlive the resource timeout and
   * start a second delete.
   */
  waitForGone = true
): Promise<string | undefined> {
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  let deleteAccepted = false;
  try {
    const protection = properties['DeletionProtection'];
    try {
      await this.getClient().send(
        new UpdateAutoScalingGroupCommand({
          AutoScalingGroupName: groupName,
          MinSize: 0,
          MaxSize: 0,
          DesiredCapacity: 0,
          ...(protection != null &&
            protection !== 'none' && { DeletionProtection: 'none' as never }),
        })
      );
    } catch (scaleError) {
      debug(
        `Could not scale AutoScalingGroup ${logicalId} to zero before retiring it: ` +
          describeAwsFailure(scaleError).detail
      );
      // The combined update can be refused transiently while instances launch, so lift
      // DeletionProtection on its own.
      if (protection != null && protection !== 'none') {
        try {
          await this.getClient().send(
            new UpdateAutoScalingGroupCommand({
              AutoScalingGroupName: groupName,
              DeletionProtection: 'none' as never,
            })
          );
        } catch (liftError) {
          debug(
            `Could not clear DeletionProtection on AutoScalingGroup ${logicalId} before ` +
              `retiring it: ${describeAwsFailure(liftError).detail}`
          );
        }
      }
    }
    const flipped = new Set<string>();
    await this.removeInstanceTerminationProtection(groupName, logicalId, maskSecrets, flipped);
    await this.removeInstanceTerminationProtection(groupName, logicalId, maskSecrets, flipped);
    await forceDeleteGroup(this, logicalId, groupName, {
      mask: maskSecrets,
    });
    deleteAccepted = true;
    if (waitForGone) await this.waitForGroupDeleted(groupName);
    debug(`Retired AutoScalingGroup ${logicalId} after its create-time wiring failed`);
    return undefined;
  } catch (cleanupError) {
    const outcome = deleteAccepted
      ? `cdkd started deleting it but could not confirm it is gone`
      : `cdkd could not delete it`;
    const cleanupFailure = describeAwsFailure(cleanupError);
    if (cleanupFailure.redacted) {
      debug(
        `Retiring AutoScalingGroup ${logicalId} after its create-time wiring failed did not ` +
          `finish: ${cleanupFailure.detail}`
      );
    }
    return maskSecrets(
      `The group was created, and ${outcome} (` +
        `${cleanupFailure.summary}); outside a rollback's re-create, the failed deploy's rollback journal records ` +
        `it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself before the next deploy: ` +
        pasteableAwsCommand(
          maskSecrets
        )`aws autoscaling delete-auto-scaling-group --auto-scaling-group-name ${groupName} --force-delete`.render()
    );
  }
}
