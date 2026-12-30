import type { ELBv2Provider } from '../elbv2-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  CreateTargetGroupCommand,
  DeleteTargetGroupCommand,
  ModifyTargetGroupCommand,
  DescribeTargetGroupsCommand,
  ModifyTargetGroupAttributesCommand,
  RegisterTargetsCommand,
  DeregisterTargetsCommand,
  type Tag,
  type ProtocolEnum,
  type TargetTypeEnum,
  type TargetGroupIpAddressTypeEnum,
  type TargetDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { detachKeptServiceHolders } from '../ecs/service-removal-keep.js';
import type {
  ResourceCreateResult,
  CreateContext,
  ResourceUpdateResult,
  SecretMasker,
} from '../../../types/resource.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  hasErrorName,
  nameHeldBefore,
  skippedCleanupText,
  type NameHeldBefore,
} from '../create-ownership.js';
import {
  targetGroupNameFromArn,
  sentElbv2Name,
  answeredHeld,
  recordedNameMask,
  readTargets,
  type TargetsRead,
  toTargetDescriptions,
  targetsSecretCause,
  TARGETS_WHAT,
  RETAIN_REMOVED_ATTRIBUTE,
  targetGroupAttributes,
} from './shared.js';
import {
  continueAfterDeadline,
  deadlineRetrySleep,
  runSwap,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { keptFields } from '../../kept-list-members.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old target
 * group.
 */
export function targetGroupCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: Tag[]; desiredTargets: Extract<TargetsRead, { kind: 'list' }> } {
  const tags: Tag[] = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const desiredTargets = readTargets(properties['Targets'], 'desired');
  if (desiredTargets.kind === 'malformed') {
    throw markNonRetryable(
      new ProvisioningError(
        `Targets of TargetGroup ${logicalId} is not a list of ${TARGETS_WHAT}` +
          `${targetsSecretCause(desiredTargets)} — the target group was not created`,
        resourceType,
        logicalId
      )
    );
  }
  const quicCidEncryptionEnabled = properties['QuicCidEncryptionEnabled'];
  if (
    quicCidEncryptionEnabled != null &&
    coerceCfnBoolean(quicCidEncryptionEnabled) === undefined
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        `QuicCidEncryptionEnabled of TargetGroup ${logicalId} must be a boolean — the target group was not created`,
        resourceType,
        logicalId
      )
    );
  }
  return { tags, desiredTargets };
}

export async function createTargetGroup(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating TargetGroup ${logicalId}`);
  const { tags, desiredTargets } = targetGroupCreatePreflight(logicalId, resourceType, properties);

  let leftBehindArn: string | undefined;
  try {
    const matcher = properties['Matcher'] as { HttpCode?: string; GrpcCode?: string } | undefined;

    const tgName = sentElbv2Name(properties, logicalId);

    const tgAttributes = this.normalizeAttributes(properties['TargetGroupAttributes']);
    const targets = toTargetDescriptions(desiredTargets.items);
    const heldBefore: NameHeldBefore =
      tgAttributes.length > 0 || targets.length > 0
        ? await nameHeldBefore(
            async () =>
              answeredHeld(
                (await this.getClient().send(new DescribeTargetGroupsCommand({ Names: [tgName] })))
                  .TargetGroups
              ),
            (error) => hasErrorName(error, ['TargetGroupNotFoundException'])
          )
        : 'free';

    const response = await this.getClient().send(
      new CreateTargetGroupCommand({
        Name: tgName,
        Protocol: properties['Protocol'] as ProtocolEnum | undefined,
        Port: properties['Port'] !== undefined ? Number(properties['Port']) : undefined,
        VpcId: properties['VpcId'] as string | undefined,
        TargetType: properties['TargetType'] as TargetTypeEnum | undefined,
        ProtocolVersion: properties['ProtocolVersion'] as string | undefined,
        HealthCheckProtocol: properties['HealthCheckProtocol'] as ProtocolEnum | undefined,
        HealthCheckPort: properties['HealthCheckPort'] as string | undefined,
        HealthCheckPath: properties['HealthCheckPath'] as string | undefined,
        HealthCheckEnabled:
          properties['HealthCheckEnabled'] !== undefined
            ? Boolean(properties['HealthCheckEnabled'])
            : undefined,
        HealthCheckIntervalSeconds:
          properties['HealthCheckIntervalSeconds'] !== undefined
            ? Number(properties['HealthCheckIntervalSeconds'])
            : undefined,
        HealthCheckTimeoutSeconds:
          properties['HealthCheckTimeoutSeconds'] !== undefined
            ? Number(properties['HealthCheckTimeoutSeconds'])
            : undefined,
        HealthyThresholdCount:
          properties['HealthyThresholdCount'] !== undefined
            ? Number(properties['HealthyThresholdCount'])
            : undefined,
        UnhealthyThresholdCount:
          properties['UnhealthyThresholdCount'] !== undefined
            ? Number(properties['UnhealthyThresholdCount'])
            : undefined,
        IpAddressType: properties['IpAddressType'] as TargetGroupIpAddressTypeEnum | undefined,
        TargetControlPort:
          properties['TargetControlPort'] !== undefined
            ? Number(properties['TargetControlPort'])
            : undefined,
        QuicCidEncryptionEnabled: coerceCfnBoolean(properties['QuicCidEncryptionEnabled']),
        ...(matcher && { Matcher: matcher }),
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    const tg = response.TargetGroups?.[0];
    if (!tg || !tg.TargetGroupArn) {
      throw new Error('CreateTargetGroup did not return TargetGroup ARN');
    }
    const tgArn = tg.TargetGroupArn;

    this.logger.debug(`Successfully created TargetGroup ${logicalId}: ${tgArn}`);
    if (heldBefore === 'free') reportCreatedResource(logicalId, resourceType, tgArn);

    try {
      if (tgAttributes.length > 0) {
        await this.getClient().send(
          new ModifyTargetGroupAttributesCommand({
            TargetGroupArn: tgArn,
            Attributes: tgAttributes,
          })
        );
        this.logger.debug(
          `Applied ${tgAttributes.length} TargetGroup attribute(s) for ${logicalId}`
        );
      }

      if (targets.length > 0) {
        await this.waitForLambdaTargetsActive(logicalId, properties['TargetType'], targets);
        await this.getClient().send(
          new RegisterTargetsCommand({
            TargetGroupArn: tgArn,
            Targets: targets,
          })
        );
        this.logger.debug(`Registered ${targets.length} target(s) for ${logicalId}`);
      }
    } catch (innerError) {
      if (heldBefore !== 'free') {
        this.logger.warn(
          maskerOrIdentity(maskSecrets)(
            skippedCleanupText(
              heldBefore,
              `TargetGroup ${logicalId} (${tgArn})`,
              pasteableAwsCommand(
                maskSecrets
              )`aws elbv2 delete-target-group --target-group-arn ${tgArn}`.render()
            )
          )
        );
      } else {
        if (isInterruptedWaitError(innerError)) {
          this.logger.warn(
            maskerOrIdentity(maskSecrets)(
              `Interrupted after creating TargetGroup ${logicalId} (${tgArn}) but before its ` +
                `targets were registered. Nothing in cdkd state refers to it, so cdkd is deleting ` +
                `it now. If that delete fails, remove it yourself: ` +
                `${pasteableAwsCommand(maskSecrets)`aws elbv2 delete-target-group --target-group-arn ${tgArn}`.render()}`
            )
          );
        }
        try {
          await continueAfterDeadline(async () => {
            await this.getClient().send(new DeleteTargetGroupCommand({ TargetGroupArn: tgArn }));
            retractCreatedResource(logicalId, resourceType, tgArn);
            this.logger.debug(
              `Cleaned up partially-created TargetGroup ${logicalId} (${tgArn}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          leftBehindArn = tgArn;
          const tgCleanupHead = `Failed to clean up partially-created TargetGroup ${logicalId} (${tgArn}): `;
          this.logger.warn(
            `${tgCleanupHead}${this.cleanupFailureText(tgCleanupHead, cleanupError, maskSecrets)} Manual deletion may be ` +
              `required before the next deploy: ` +
              `${pasteableAwsCommand(maskSecrets)`aws elbv2 delete-target-group --target-group-arn ${tgArn}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    return {
      physicalId: tgArn,
      attributes: targetGroupAttributes(tg, tgArn),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create TargetGroup ${logicalId}: ${text}`,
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

/**
 * TargetControlPort has no modify API (schema omits createOnly), so replace. An absent QuicCid flag
 * means false, except on a readback.
 */
export function immutableTargetGroupChange(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  fromReadback: boolean
): string | undefined {
  const differs = (key: string, read: (value: unknown) => unknown): boolean =>
    JSON.stringify(read(properties[key])) !== JSON.stringify(read(previousProperties[key]));
  if (differs('IpAddressType', (v) => v)) return 'IpAddressType';
  const port = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));
  if (port(properties['TargetControlPort']) !== port(previousProperties['TargetControlPort'])) {
    return 'TargetControlPort';
  }
  const quic = 'QuicCidEncryptionEnabled';
  const flag = (v: unknown): unknown => (v === undefined ? false : (coerceCfnBoolean(v) ?? v));
  if (!(fromReadback && properties[quic] === undefined) && differs(quic, flag)) return quic;
  return undefined;
}

export async function updateTargetGroup(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  callerMaskSecrets?: SecretMasker,
  fromReadback = false
): Promise<ResourceUpdateResult> {
  const maskSecrets = recordedNameMask(
    callerMaskSecrets,
    previousProperties['Name'],
    targetGroupNameFromArn(physicalId)
  );
  this.logger.debug(`Updating TargetGroup ${logicalId}: ${maskSecrets(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const immutableKey = immutableTargetGroupChange(properties, previousProperties, fromReadback);
  if (immutableKey !== undefined) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `ELBv2 TargetGroup ${immutableKey} is immutable on AWS — no Modify* API accepts it; it is fixed at creation. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
    );
  }

  const { newTargets, oldTargets } = await this.readUpdateTargets(
    logicalId,
    physicalId,
    resourceType,
    properties['Targets'],
    previousProperties['Targets'],
    properties['Port']
  );

  try {
    // The drift readback emits `Matcher: {}` for non-HTTP groups, and ModifyTargetGroup rejects an
    // empty Matcher.
    const rawMatcher = properties['Matcher'] as
      | { HttpCode?: string; GrpcCode?: string }
      | undefined;
    const matcher =
      rawMatcher && (rawMatcher.HttpCode !== undefined || rawMatcher.GrpcCode !== undefined)
        ? rawMatcher
        : undefined;

    // CloudFormation retains removed health-check fields, except `HealthCheckPort`, which resets
    // to `traffic-port`.
    const healthCheckPort = clearOnUpdateRemoval(
      properties['HealthCheckPort'] as string | undefined,
      previousProperties['HealthCheckPort'] as string | undefined,
      'traffic-port'
    );

    await this.getClient().send(
      new ModifyTargetGroupCommand({
        TargetGroupArn: physicalId,
        HealthCheckProtocol: properties['HealthCheckProtocol'] as ProtocolEnum | undefined,
        HealthCheckPort: healthCheckPort,
        HealthCheckPath: properties['HealthCheckPath'] as string | undefined,
        HealthCheckEnabled:
          properties['HealthCheckEnabled'] !== undefined
            ? Boolean(properties['HealthCheckEnabled'])
            : undefined,
        HealthCheckIntervalSeconds:
          properties['HealthCheckIntervalSeconds'] !== undefined
            ? Number(properties['HealthCheckIntervalSeconds'])
            : undefined,
        HealthCheckTimeoutSeconds:
          properties['HealthCheckTimeoutSeconds'] !== undefined
            ? Number(properties['HealthCheckTimeoutSeconds'])
            : undefined,
        HealthyThresholdCount:
          properties['HealthyThresholdCount'] !== undefined
            ? Number(properties['HealthyThresholdCount'])
            : undefined,
        UnhealthyThresholdCount:
          properties['UnhealthyThresholdCount'] !== undefined
            ? Number(properties['UnhealthyThresholdCount'])
            : undefined,
        ...(matcher && { Matcher: matcher }),
      })
    );

    const tgAttrDiff = this.diffAttributeBag(
      'TargetGroupAttributes',
      logicalId,
      properties['TargetGroupAttributes'],
      previousProperties['TargetGroupAttributes'],
      RETAIN_REMOVED_ATTRIBUTE,
      fromReadback,
      maskSecrets
    );
    if (tgAttrDiff.length > 0) {
      await this.getClient().send(
        new ModifyTargetGroupAttributesCommand({
          TargetGroupArn: physicalId,
          Attributes: tgAttrDiff,
        })
      );
      this.logger.debug(
        `Applied ${tgAttrDiff.length} TargetGroupAttributes change(s) for ${logicalId}`
      );
    }

    // Register before deregistering so a re-spelled target never has zero registrations; only a
    // QuicServerId change to another id deregisters first.
    const targetKey = (t: TargetDescription) =>
      JSON.stringify([t.Id, t.Port ?? null, t.AvailabilityZone ?? null, t.QuicServerId ?? null]);
    const oldTargetKeys = new Set(oldTargets.map(targetKey));
    const newTargetKeys = new Set(newTargets.map(targetKey));
    const targetsToRegister = newTargets.filter((t) => !oldTargetKeys.has(targetKey(t)));
    const targetsToDeregister = oldTargets.filter((t) => !newTargetKeys.has(targetKey(t)));
    // AWS refuses a QuicServerId change unless deregistered first, except a change to no server
    // id.
    const baseKey = (t: TargetDescription) =>
      JSON.stringify([t.Id, t.Port ?? null, t.AvailabilityZone ?? null]);
    const quicRegisterBaseKeys = new Set(
      targetsToRegister.filter((t) => t.QuicServerId !== undefined).map(baseKey)
    );
    const deregisterFirst = targetsToDeregister.filter((t) => quicRegisterBaseKeys.has(baseKey(t)));
    const deregisterAfter = targetsToDeregister.filter(
      (t) => !quicRegisterBaseKeys.has(baseKey(t))
    );
    const sendDeregister = async (targets: TargetDescription[]): Promise<void> => {
      if (targets.length === 0) return;
      await this.getClient().send(
        new DeregisterTargetsCommand({
          TargetGroupArn: physicalId,
          Targets: targets,
        })
      );
      this.logger.debug(`Deregistered ${targets.length} target(s) for ${logicalId}`);
    };
    // Wait before the early deregister to keep the unregistered window short.
    if (targetsToRegister.length > 0) {
      await this.waitForLambdaTargetsActive(logicalId, properties['TargetType'], targetsToRegister);
    }
    const register = async (targets: TargetDescription[]): Promise<void> => {
      if (targets.length === 0) return;
      await this.getClient().send(
        new RegisterTargetsCommand({
          TargetGroupArn: physicalId,
          Targets: targets,
        })
      );
      this.logger.debug(`Registered ${targets.length} target(s) for ${logicalId}`);
    };
    if (deregisterFirst.length === 0) {
      throwIfDeadlineExpired();
      await register(targetsToRegister);
    } else {
      // The early deregister and re-register under a new QuicServerId run as one swap: a failed
      // register restores the targets.
      const swappedBaseKeys = new Set(deregisterFirst.map(baseKey));
      const reRegistered = targetsToRegister.filter((t) => swappedBaseKeys.has(baseKey(t)));
      await runSwap({
        what: `TargetGroup ${logicalId} QuicServerId change`,
        first: async (accepted) => {
          await sendDeregister(deregisterFirst);
          accepted();
        },
        second: () => register(reRegistered),
        recover: async (registerError) => {
          try {
            await this.getClient().send(
              new RegisterTargetsCommand({
                TargetGroupArn: physicalId,
                Targets: deregisterFirst,
              })
            );
          } catch (reRegisterError) {
            throw new Error(
              `${deregisterFirst.length} target(s) were deregistered to change their QuicServerId and ` +
                `could not be registered again; register them with their previous QuicServerId`,
              { cause: new AggregateError([registerError, reRegisterError]) }
            );
          }
        },
      });
      await register(targetsToRegister.filter((t) => !swappedBaseKeys.has(baseKey(t))));
    }
    await sendDeregister(deregisterAfter);

    const describeResponse = await this.getClient().send(
      new DescribeTargetGroupsCommand({ TargetGroupArns: [physicalId] })
    );
    const tg = describeResponse.TargetGroups?.[0];

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskSecrets
    );

    this.logger.debug(`Successfully updated TargetGroup ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: targetGroupAttributes(tg ?? {}, physicalId),
      ...keptFields(resourceType, properties),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update TargetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

const HELD_BY_ROUTER = /currently in use by a listener or a rule/;
export const targetGroupRelease: {
  intervalMs: number;
  retries: number;
  sleep?: (ms: number) => Promise<void>;
} = { intervalMs: 3_000, retries: 20 };

/**
 * ECS and CodeDeploy move target groups between listeners and rules on AWS, so no recorded order
 * covers one deleted in the same run. As CloudFormation does, try again; bounded, because a rule
 * that stays holds the group for good.
 */
async function deleteOnceReleased(
  this: ELBv2Provider,
  logicalId: string,
  arn: string
): Promise<void> {
  const watch = startInterruptWatch(`the delete of target group ${logicalId}`);
  let refusal: unknown;
  try {
    for (let retry = 0; ; retry++) {
      throwIfDeadlineExpired(refusal);
      try {
        await this.getClient().send(new DeleteTargetGroupCommand({ TargetGroupArn: arn }));
        return;
      } catch (error) {
        if (!HELD_BY_ROUTER.test(describeAwsFailure(error).detail)) throw error;
        refusal = error;
      }
      if (retry < targetGroupRelease.retries && !watch.isInterrupted()) {
        this.logger.debug(
          safeMsg`TargetGroup ${logicalId} is still in use by a listener or a rule; trying again`
        );
        await deadlineRetrySleep(targetGroupRelease.intervalMs, refusal, targetGroupRelease.sleep);
        if (!watch.isInterrupted()) continue;
      }
      // Marked: the cleanup of a replaced copy retries an in-use refusal itself.
      throw refusal instanceof Error ? markNonRetryable(refusal) : refusal;
    }
  } finally {
    watch.dispose();
  }
}

export async function deleteTargetGroup(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting TargetGroup ${logicalId}: ${physicalId}`);

  // ELB deletes a target group an ECS service still holds: detach this stack's kept holders first.
  await detachKeptServiceHolders(
    { kind: 'target-group', arn: physicalId },
    this.getClient(),
    this.logger
  );

  try {
    await deleteOnceReleased.call(this, logicalId, physicalId);
    this.logger.debug(`Successfully deleted TargetGroup ${logicalId}`);
  } catch (error) {
    if (this.isDeleteTargetGone(error, context, 'TargetGroupNotFoundException')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logDeleteTargetGone(
        context,
        'Target group',
        physicalId,
        logicalId,
        `TargetGroup ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete TargetGroup ${logicalId}: ${text}`,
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
