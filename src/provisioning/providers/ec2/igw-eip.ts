import {
  CreateInternetGatewayCommand,
  DeleteInternetGatewayCommand,
  AllocateAddressCommand,
  ReleaseAddressCommand,
  DescribeAddressesCommand,
  AssociateAddressCommand,
  DisassociateAddressCommand,
  type Address,
  type AllocateAddressCommandInput,
  type AllocateAddressCommandOutput,
  type CreateInternetGatewayCommandOutput,
} from '@aws-sdk/client-ec2';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { unreadCause } from '../../unread-keys.js';
import { isMarkedNotGone, markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { replayWarn, requireConfigString } from '../../config-shape.js';
import { packCompositeId, type CompositeIdOptions } from '../../composite-id.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { replayedSendWindow } from '../ambiguous-create.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { isThrottlingError, markNonRetryable } from '../../../deployment/retryable-errors.js';
import { withRetry } from '../../../deployment/retry.js';
import { InterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { waitUnlessInterrupted } from '../../cloud-control/handler-settle.js';
import { readsStatusAgain } from '../../status-read-again.js';
import {
  allocateAddressLatch,
  createInternetGatewayLatch,
  ec2IdsCreatedByThisProcess,
  isNamedError,
  EIP_ALLOCATION_NOT_FOUND_NAMES,
} from './common.js';
import { markDeleteStarted } from '../../delete-started.js';
import { inlineChildHolds, leftToInlineChild } from '../../inline-parent-holders.js';
import { isAboutAnotherResource, isGoneAnswer } from './gone-answer.js';
import type { EC2Provider } from '../ec2-provider.js';
import { awaitDeferredResource } from '../../deferred-readiness.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: replacement runs it before deleting the old gateway. */
export function createInternetGatewayPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags> } {
  return {
    desiredTags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId),
  };
}

export async function createInternetGateway(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating InternetGateway ${logicalId}`);
  const { desiredTags } = this.createInternetGatewayPreflight(logicalId, resourceType, properties);

  try {
    const createClient = await this.getCreateClient();
    const orphanWindow = createInternetGatewayLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanInternetGateways(
        logicalId,
        desiredTags,
        orphanWindow,
        context
      );
    }
    const attemptStartMs = Date.now();
    let response: CreateInternetGatewayCommandOutput;
    let tagsApplied: boolean;
    try {
      ({ response, tagsApplied } = await this.sendTaggedCreate(
        logicalId,
        'internet-gateway',
        desiredTags,
        (TagSpecifications) =>
          createClient.send(
            new CreateInternetGatewayCommand(TagSpecifications ? { TagSpecifications } : {})
          )
      ));
    } catch (error) {
      createInternetGatewayLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }
    const igwId = response.InternetGateway!.InternetGatewayId!;
    ec2IdsCreatedByThisProcess.add(igwId);
    const igwReplayWindow = replayedSendWindow(response, attemptStartMs);
    if (igwReplayWindow !== undefined) {
      await this.reportPossibleOrphanInternetGateways(
        logicalId,
        desiredTags,
        igwReplayWindow,
        context
      );
    }

    if (!tagsApplied)
      await this.applyTags(igwId, desiredTags, logicalId, maskerOrIdentity(context?.maskSecrets));

    this.logger.debug(`Successfully created InternetGateway ${logicalId}: ${igwId}`);

    return {
      physicalId: igwId,
      attributes: {
        InternetGatewayId: igwId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create InternetGateway ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateTagsOnly(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  vpcIdCreateOnly: boolean,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const label = resourceType.slice('AWS::EC2::'.length);
  this.logger.debug(safeMsg`Updating ${label} ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  if (vpcIdCreateOnly) {
    const next = properties['VpcId'];
    const prev = previousProperties['VpcId'];
    if (next !== undefined && prev !== undefined && next !== prev) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `destroy + redeploy the ${label} (and the resources that depend on it). VpcId is immutable in AWS`
      );
    }
  }
  await this.applyTagDiff(
    physicalId,
    resourceType,
    logicalId,
    previousProperties['Tags'],
    properties['Tags'],
    maskerOrIdentity(context?.maskSecrets)
  );
  // No `attributes`: a partial set would replace the stored ones.
  return { physicalId, wasReplaced: false };
}

export async function deleteInternetGateway(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting InternetGateway ${logicalId}: ${physicalId}`);

  try {
    await this.withDependencyViolationRetry(
      () =>
        this.ec2Client.send(new DeleteInternetGatewayCommand({ InternetGatewayId: physicalId })),
      { description: `DeleteInternetGateway ${logicalId} (${physicalId})` }
    );
    this.logger.debug(`Successfully deleted InternetGateway ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`InternetGateway ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete InternetGateway ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

// EIP physicalId is `PublicIp|AllocationId` (Cloud Control shape); existing state depends on it.

export function eipPhysicalId(
  this: EC2Provider,
  logicalId: string,
  publicIp: string,
  allocationId: string,
  options?: CompositeIdOptions
): string {
  return packCompositeId(
    'AWS::EC2::EIP',
    logicalId,
    [
      { name: 'publicIp', value: publicIp },
      { name: 'allocationId', value: allocationId },
    ],
    options
  );
}

export function parseEipPhysicalId(
  this: EC2Provider,
  physicalId: string
): {
  publicIp?: string | undefined;
  allocationId?: string | undefined;
} {
  if (physicalId.includes('|')) {
    const [publicIp, allocationId] = physicalId.split('|');
    return { publicIp, allocationId };
  }
  if (physicalId.startsWith('eipalloc-')) return { allocationId: physicalId };
  return { publicIp: physicalId };
}

export function wrapEipCreateError(
  provider: EC2Provider,
  logicalId: string,
  resourceType: string,
  error: unknown,
  context: CreateContext | undefined
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create EIP ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

/** Must make no AWS call: replacement runs it before deleting the old address. */
export function createEipPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; domain: 'vpc' | 'standard' } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  try {
    const domain = requireConfigString(
      properties['Domain'],
      'vpc',
      'AWS::EC2::EIP Domain',
      replayWarn(this.logger, context)
    ) as 'vpc' | 'standard';
    return { desiredTags, domain };
  } catch (error) {
    throw wrapEipCreateError(this, logicalId, resourceType, error, context);
  }
}

export async function createEip(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating EIP ${logicalId}`);
  const { desiredTags, domain } = this.createEipPreflight(
    logicalId,
    resourceType,
    properties,
    context
  );

  let allocationId: string;
  let publicIp: string;
  let created = false;
  let createdId: string | undefined;
  let allocatedId: string | undefined;
  try {
    const input: AllocateAddressCommandInput = {
      Domain: domain,
      NetworkBorderGroup: properties['NetworkBorderGroup'] as string | undefined,
      PublicIpv4Pool: properties['PublicIpv4Pool'] as string | undefined,
    };
    const createClient = await this.getCreateClient();
    const orphanWindow = allocateAddressLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanAddresses(
        logicalId,
        input,
        desiredTags,
        orphanWindow,
        context
      );
    }
    const attemptStartMs = Date.now();
    let response: AllocateAddressCommandOutput;
    let tagsApplied: boolean;
    try {
      ({ response, tagsApplied } = await this.sendTaggedCreate(
        logicalId,
        'elastic-ip',
        desiredTags,
        (TagSpecifications) =>
          createClient.send(
            new AllocateAddressCommand(TagSpecifications ? { ...input, TagSpecifications } : input)
          )
      ));
    } catch (error) {
      allocateAddressLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    created = true;
    allocationId = response.AllocationId!;
    allocatedId = allocationId;
    publicIp = response.PublicIp!;
    try {
      createdId = this.eipPhysicalId(logicalId, publicIp, allocationId);
    } catch {
      createdId = allocationId;
    }
    reportCreatedResource(logicalId, resourceType, createdId);
    ec2IdsCreatedByThisProcess.add(allocationId);
    const eipReplayWindow = replayedSendWindow(response, attemptStartMs);
    if (eipReplayWindow !== undefined) {
      await this.reportPossibleOrphanAddresses(
        logicalId,
        input,
        desiredTags,
        eipReplayWindow,
        context
      );
    }

    if (!tagsApplied)
      await this.applyTags(
        allocationId,
        desiredTags,
        logicalId,
        maskerOrIdentity(context?.maskSecrets)
      );

    const instanceId = properties['InstanceId'] as string | undefined;
    if (instanceId) {
      let associate = true;
      if (process.env['CDKD_NO_WAIT'] === 'true') {
        const ready = awaitDeferredResource(
          logicalId,
          resourceType,
          instanceId,
          `Elastic IP ${logicalId} is associated with it, which AWS refuses until it is running`
        );
        if (ready !== undefined) await ready;
        else associate = false;
      }
      if (!associate) {
        this.logger.warn(
          `EIP ${logicalId} (${allocationId}) was NOT associated with ${displayIdent(instanceId)}: --no-wait skips the instance running-state wait, and AssociateAddress rejects an instance that is not yet running. Verify and associate once the instance is running: ${pasteableAwsCommand(context?.maskSecrets)`aws ec2 describe-instances --instance-ids ${instanceId} --query 'Reservations[].Instances[].State.Name' && aws ec2 associate-address --allocation-id ${allocationId} --instance-id ${instanceId}`.render()}`
        );
      } else {
        await this.ec2Client.send(
          new AssociateAddressCommand({ AllocationId: allocationId, InstanceId: instanceId })
        );
        this.logger.debug(`Associated EIP ${logicalId} (${allocationId}) to ${instanceId}`);
      }
    }

    this.logger.debug(`Successfully created EIP ${logicalId}: ${allocationId} (${publicIp})`);
  } catch (error) {
    if (created) markAuxiliaryFailure(error, logicalId);
    if (createdId !== undefined && allocatedId !== undefined) {
      try {
        const createdIdNow = createdId;
        await continueAfterDeadline(async () => {
          // NotFound does not prove release: a just-allocated address can read as not found.
          const releaseId = allocatedId;
          const watch = startInterruptWatch(`EIP ${logicalId} release`);
          try {
            await withRetry(
              () => this.ec2Client.send(new ReleaseAddressCommand({ AllocationId: releaseId })),
              logicalId,
              {
                maxRetries: 4,
                initialDelayMs: 500,
                isRetryable: (_text, releaseError) => isThrottlingError(releaseError),
                isInterrupted: watch.isInterrupted,
                onInterrupted: watch.onInterrupted,
              }
            );
          } finally {
            watch.dispose();
          }
          retractCreatedResource(logicalId, resourceType, createdIdNow);
          createdId = undefined;
          this.logger.debug(safeMsg`Released partially-created EIP ${logicalId} (${allocatedId})`);
        });
      } catch (cleanupError) {
        const cleanupText = this.warnFailureSentence(
          `Failed to release partially-created EIP ${logicalId} (${allocatedId}): `,
          cleanupError,
          maskerOrIdentity(context?.maskSecrets)
        );
        this.logger.warn(
          safeMsg`Failed to release partially-created EIP ${logicalId} (${allocatedId}): ${cleanupText} Manual release may be required: ${pasteableAwsCommand(context?.maskSecrets)`aws ec2 release-address --allocation-id ${allocatedId}`.render()}`
        );
      }
    }
    const thrown = wrapEipCreateError(this, logicalId, resourceType, error, context);
    if (createdId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdId);
      // AllocateAddress has no idempotency token, so a retry would allocate a second address.
      markNonRetryable(thrown);
    }
    throw thrown;
  }

  // Stays outside the try, whose catch would report a refusal as an allocation failure.
  return {
    physicalId: this.eipPhysicalId(logicalId, publicIp, allocationId, {
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }),
    attributes: {
      AllocationId: allocationId,
      PublicIp: publicIp,
    },
  };
}

export async function updateEip(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // CloudFormation neither replaces nor changes the address on a Domain / PublicIpv4Pool change.
  this.logger.debug(`Updating EIP ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const { allocationId } = this.parseEipPhysicalId(physicalId);
  if (allocationId) {
    await this.applyTagDiff(
      allocationId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskerOrIdentity(context?.maskSecrets)
    );

    const oldInstanceId = previousProperties['InstanceId'] as string | undefined;
    const newInstanceId = properties['InstanceId'] as string | undefined;
    if (oldInstanceId !== newInstanceId) {
      if (newInstanceId) {
        if (process.env['CDKD_NO_WAIT'] === 'true') {
          const ready = awaitDeferredResource(
            logicalId,
            resourceType,
            newInstanceId,
            `Elastic IP ${logicalId} is associated with it, which AWS refuses until it is running`
          );
          if (ready !== undefined) await ready;
        }
        try {
          await this.ec2Client.send(
            new AssociateAddressCommand({
              AllocationId: allocationId,
              InstanceId: newInstanceId,
              AllowReassociation: true,
            })
          );
        } catch (error) {
          if (process.env['CDKD_NO_WAIT'] === 'true' && this.isIncorrectInstanceStateError(error)) {
            this.logger.warn(
              `EIP ${logicalId} (${displayIdent(allocationId)}) was NOT associated with ${displayIdent(newInstanceId)}: --no-wait skips the instance running-state wait, and AssociateAddress rejects an instance that is not yet running. Verify and associate once the instance is running: ${pasteableAwsCommand()`aws ec2 describe-instances --instance-ids ${newInstanceId} --query 'Reservations[].Instances[].State.Name' && aws ec2 associate-address --allocation-id ${allocationId} --instance-id ${newInstanceId} --allow-reassociation`.render()}`
            );
          } else {
            throw error;
          }
        }
      } else {
        const child = 'AWS::EC2::EIPAssociation';
        const holds = inlineChildHolds(child, logicalId, physicalId, oldInstanceId);
        if (leftToInlineChild(child, logicalId, holds, this.logger)) {
          return { physicalId, wasReplaced: false };
        }
        const desc = await this.ec2Client.send(
          new DescribeAddressesCommand({ AllocationIds: [allocationId] })
        );
        const { AssociationId: associationId, NetworkInterfaceId: eni } = desc.Addresses?.[0] ?? {};
        if (
          associationId &&
          !leftToInlineChild(child, logicalId, holds, this.logger, [associationId, eni])
        ) {
          await this.ec2Client.send(
            new DisassociateAddressCommand({ AssociationId: associationId })
          );
        }
      }
    }
  }
  return { physicalId, wasReplaced: false };
}

export async function deleteEip(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext,
  properties?: Record<string, unknown>
): Promise<void> {
  this.logger.debug(`Deleting EIP ${logicalId}: ${physicalId}`);
  const parsed = this.parseEipPhysicalId(physicalId);
  // A released public IP can come back on another allocation, so the recorded id wins over a lookup.
  const recorded = context?.recordedAttributes?.['AllocationId'];
  let allocationId =
    parsed.allocationId ||
    (typeof recorded === 'string' && recorded.startsWith('eipalloc-') ? recorded : undefined);
  const provenAllocation = allocationId !== undefined;

  if (!allocationId && parsed.publicIp) {
    const lookup = await this.ec2Client.send(
      new DescribeAddressesCommand({ PublicIps: [parsed.publicIp] })
    );
    allocationId = lookup.Addresses?.[0]?.AllocationId;
    if (!allocationId) {
      this.logger.debug(`EIP ${physicalId} not found on lookup, skipping deletion`);
      return;
    }
  }

  const release = () =>
    this.withDependencyViolationRetry(() => releaseOnceLetGo.call(this, logicalId, allocationId), {
      description: `ReleaseAddress ${logicalId} (${allocationId})`,
    });
  try {
    try {
      await release();
    } catch (error) {
      // ReleaseAddress refuses an associated address. CloudFormation detaches it from whatever
      // holds it, an association made outside the stack included.
      if (!isNamedError(error, EIP_IN_USE_NAMES)) throw error;
      throwIfDeadlineExpired(error);
      const freed = await disassociateBeforeRelease.call(
        this,
        logicalId,
        allocationId,
        properties,
        provenAllocation
      );
      if (freed === 'not-freed') throw error;
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            throwIfDeadlineExpired();
            await release();
            break;
          } catch (retryError) {
            if (attempt >= EIP_RELEASE_AFTER_DISASSOCIATE_ATTEMPTS) throw retryError;
            if (!isNamedError(retryError, EIP_IN_USE_NAMES)) throw retryError;
            await deadlineRetrySleep(2000, retryError, (ms) => this.sleep(ms));
          }
        }
      } catch (retryError) {
        throw freed === 'disassociated' ? markDeleteStarted(retryError) : retryError;
      }
    }
    this.logger.debug(`Successfully deleted EIP ${logicalId}`);
  } catch (error) {
    if (!isMarkedNotGone(error) && isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  Elastic IP ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`EIP ${physicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete EIP ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

const EIP_SERVICE_HOLD_MS = 5 * 60_000;
const EIP_SERVICE_HOLD_POLL_MS = 5_000;
const EIP_FREE_RETRIES = 2;

/**
 * A deleted load balancer holds its addresses for a while, and ReleaseAddress answers AuthFailure
 * until it lets go. AuthFailure on an address with no association is a real refusal.
 */
async function releaseOnceLetGo(
  this: EC2Provider,
  logicalId: string,
  allocationId: string | undefined
): Promise<void> {
  const deadline = Date.now() + EIP_SERVICE_HOLD_MS;
  let announced = false;
  let refusedWhenFree = 0;
  let refusal: unknown;
  let holderGoing: boolean;
  for (;;) {
    throwIfDeadlineExpired(refusal);
    try {
      await this.ec2Client.send(new ReleaseAddressCommand({ AllocationId: allocationId }));
      return;
    } catch (error) {
      // The holder's interface can vanish before the address is free: the address is still there.
      holderGoing = isAboutAnotherResource(error, 'AWS::EC2::EIP', allocationId ?? '');
      if (!holderGoing && !isNamedError(error, EIP_SERVICE_HELD_NAMES)) throw error;
      refusal = error;
      if (holderGoing) {
        this.logger.debug(
          safeMsg`EIP ${logicalId} (${allocationId}) release got another resource's not-found (${(error as Error).name}); sending it again`
        );
      }
    }
    const held = await heldByService.call(this, logicalId, allocationId);
    if (held.by === 'nothing cdkd can wait for') throw refusal;
    // EC2 can still refuse for a moment after it stops showing the association.
    if (held.by === 'nobody' && !holderGoing && ++refusedWhenFree > EIP_FREE_RETRIES) throw refusal;
    if (Date.now() >= deadline) {
      if (held.by !== 'a service') throw markNotGone(markNonRetryable(refusal as Error));
      const { summary, detail } = describeAwsFailure(refusal);
      this.logger.debug(safeMsg`EIP ${logicalId} release was refused: ${detail}`);
      throw markNotGone(
        markNonRetryable(
          new Error(
            `AWS refused the release because a service still holds the address (association ${held.association}). Delete or detach what uses it, then run the command again. AWS said: ${summary}`,
            { cause: refusal }
          )
        )
      );
    }
    if (held.by === 'a service' && !announced) {
      announced = true;
      this.logger.info(
        safeMsg`Elastic IP ${logicalId} (${allocationId}) is still held by the service it was attached to; waiting for AWS to let it go`
      );
    }
    const go = await waitUnlessInterrupted(
      (ms) => deadlineRetrySleep(ms, refusal, (t) => this.sleep(t)),
      EIP_SERVICE_HOLD_POLL_MS,
      `EIP ${logicalId} release`
    );
    if (!go) throw new InterruptedWaitError(`EIP ${logicalId} release`);
  }
}

const EIP_SERVICE_HELD_NAMES: ReadonlySet<string> = new Set(['AuthFailure']);

type EipHolder =
  | { by: 'a service'; association: string }
  | { by: 'nobody' | 'unread' | 'nothing cdkd can wait for' };

async function heldByService(
  this: EC2Provider,
  logicalId: string,
  allocationId: string | undefined
): Promise<EipHolder> {
  if (allocationId === undefined) return { by: 'nothing cdkd can wait for' };
  let address: Address | undefined;
  try {
    const described = await this.ec2Client.send(
      new DescribeAddressesCommand({ AllocationIds: [allocationId] })
    );
    address = described.Addresses?.[0];
  } catch (error) {
    if (readsStatusAgain(error, this.logger, `EIP ${logicalId} release`)) return { by: 'unread' };
    // The next release answers for itself: only its own not-found proves the address gone.
    if (isNamedError(error, EIP_ALLOCATION_NOT_FOUND_NAMES)) return { by: 'nobody' };
    this.logger.debug(
      safeMsg`Could not read EIP ${logicalId} (${allocationId}) after its release was refused: ${error instanceof Error ? error.name : 'unknown error'}`
    );
    return { by: 'nothing cdkd can wait for' };
  }
  if (address?.AssociationId === undefined) return { by: 'nobody' };
  // An association with an instance ends only when someone ends it.
  if (address.InstanceId) return { by: 'nothing cdkd can wait for' };
  return { by: 'a service', association: address.AssociationId };
}

const EIP_IN_USE_NAMES: ReadonlySet<string> = new Set(['InvalidIPAddress.InUse']);
const EIP_RELEASE_AFTER_DISASSOCIATE_ATTEMPTS = 5;

type EipFreed = 'disassociated' | 'gone' | 'not-freed';

async function disassociateBeforeRelease(
  this: EC2Provider,
  logicalId: string,
  allocationId: string | undefined,
  properties: Record<string, unknown> | undefined,
  provenAllocation: boolean
): Promise<EipFreed> {
  if (!allocationId) return 'not-freed';
  let address: Address | undefined;
  try {
    const described = await this.ec2Client.send(
      new DescribeAddressesCommand({ AllocationIds: [allocationId] })
    );
    address = described.Addresses?.[0];
  } catch (error) {
    if (isThrottlingError(error)) throw markNotGone(error);
    this.logger.debug(
      safeMsg`Could not read EIP ${logicalId} (${allocationId}) to disassociate it: ${error instanceof Error ? error.name : 'unknown error'}`
    );
    return 'not-freed';
  }
  if (!address) return 'not-freed';
  if (!address.AssociationId) return 'gone';
  const own = address.InstanceId !== undefined && address.InstanceId === properties?.['InstanceId'];
  // An allocation found by its public IP alone may be another owner's.
  if (!provenAllocation && !own) return 'not-freed';
  // The kind only: the id can be a value the template took from a secret.
  const holder = address.InstanceId !== undefined ? 'an instance' : 'a network interface';
  if (own) {
    this.logger.debug(
      safeMsg`Disassociating EIP ${logicalId} (${allocationId}) from its instance before release`
    );
  } else {
    this.logger.info(
      safeMsg`Elastic IP ${logicalId} (${allocationId}) is still attached to ${holder}; detaching it before the release`
    );
  }
  throwIfDeadlineExpired();
  try {
    await this.ec2Client.send(
      new DisassociateAddressCommand({ AssociationId: address.AssociationId })
    );
  } catch (error) {
    // Not-found counts as disassociated: an SDK retry can see it after the first attempt landed.
    if (isNamedError(error, EIP_ASSOCIATION_NOT_FOUND_NAMES)) return 'disassociated';
    const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
      ?.httpStatusCode;
    if (isThrottlingError(error) || status === undefined || status >= 500) throw markNotGone(error);
    // The refused release stays the reported failure: this one may read as "not found".
    this.logger.warn(
      safeMsg`AWS refused to detach Elastic IP ${logicalId} (${allocationId}) from ${holder} (${unreadCause(error, 'ec2:DisassociateAddress')}); detach it, then delete again`
    );
    return 'not-freed';
  }
  return 'disassociated';
}

const EIP_ASSOCIATION_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidAssociationID.NotFound',
]);

export async function getEipAttribute(
  this: EC2Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const { publicIp, allocationId } = this.parseEipPhysicalId(physicalId);
  if (attributeName === 'AllocationId' && allocationId) return allocationId;
  if (attributeName === 'PublicIp' && publicIp) return publicIp;

  const filter = allocationId
    ? { AllocationIds: [allocationId] }
    : { PublicIps: publicIp ? [publicIp] : [] };
  const response = await this.ec2Client.send(new DescribeAddressesCommand(filter));
  const addr = response.Addresses?.[0];
  if (!addr) return undefined;
  switch (attributeName) {
    case 'AllocationId':
      return addr.AllocationId;
    case 'PublicIp':
      return addr.PublicIp;
    default:
      return undefined;
  }
}

export const igwEipMethods = {
  createInternetGatewayPreflight,
  createEipPreflight,
  createInternetGateway,
  updateTagsOnly,
  deleteInternetGateway,
  eipPhysicalId,
  parseEipPhysicalId,
  createEip,
  updateEip,
  deleteEip,
  getEipAttribute,
};
