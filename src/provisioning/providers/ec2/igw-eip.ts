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
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { isThrottlingError, markNonRetryable } from '../../../deployment/retryable-errors.js';
import { withRetry } from '../../../deployment/retry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  allocateAddressLatch,
  createInternetGatewayLatch,
  ec2IdsCreatedByThisProcess,
  isNamedError,
} from './common.js';
import { markDeleteStarted } from '../../delete-started.js';
import type { EC2Provider } from '../ec2-provider.js';
import { awaitDeferredResource } from '../../deferred-readiness.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: a replacement runs it before deleting the old gateway. */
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

/**
 * `drift --revert` calls update() without replacement classification, so a create-only `VpcId`
 * change is refused here.
 */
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
    if (this.isNotFoundError(error)) {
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

// EIP physicalId is `PublicIp|AllocationId`, the Cloud Control shape; existing state depends on
// it.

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

/** Must make no AWS call: a replacement runs it before deleting the old address. */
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

    // Under --no-wait the instance may be `pending`; AssociateAddress rejects that with
    // `IncorrectInstanceState`, which is not retried.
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
          // The template's InstanceId is unvalidated under --no-wait, so print it only through
          // `displayIdent`.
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
        // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
        const createdIdNow = createdId;
        await continueAfterDeadline(async () => {
          // NotFound does not prove release: a just-allocated address can read as not found.
          const releaseId = allocatedId;
          const watch = startInterruptWatch(`EIP ${logicalId} release`);
          try {
            await withRetry(
              () => this.ec2Client.send(new ReleaseAddressCommand({ AllocationId: releaseId })),
              logicalId,
              // go-to-k/cdkd#8837: runs on past the --resource-timeout: it
              // releases the failed create's address, which nothing else would.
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
      // AllocateAddress sends no idempotency token, so an engine retry would allocate a second
      // address.
      markNonRetryable(thrown);
    }
    throw thrown;
  }

  // Stays outside the try, whose catch would report a refusal as an allocation failure.
  return {
    physicalId: this.eipPhysicalId(logicalId, publicIp, allocationId, {
      // The refusal quotes the segment value, so always pass the masker.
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
  // CloudFormation neither replaces nor changes the address on a `Domain` / `PublicIpv4Pool`
  // change, so neither is applied.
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
        // Attempt the association even under --no-wait: the target is often an already running
        // instance.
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
        const desc = await this.ec2Client.send(
          new DescribeAddressesCommand({ AllocationIds: [allocationId] })
        );
        const associationId = desc.Addresses?.[0]?.AssociationId;
        if (associationId) {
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
  let allocationId = parsed.allocationId;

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
    this.withDependencyViolationRetry(
      () => this.ec2Client.send(new ReleaseAddressCommand({ AllocationId: allocationId })),
      { description: `ReleaseAddress ${logicalId} (${allocationId})` }
    );
  try {
    try {
      await release();
    } catch (error) {
      // ReleaseAddress refuses an associated address; disassociate only the association this EIP's
      // own `InstanceId` made.
      if (!isNamedError(error, EIP_IN_USE_NAMES)) throw error;
      // go-to-k/cdkd#8837: no disassociation once the deadline fired.
      throwIfDeadlineExpired(error);
      const freed = await disassociateOwnAssociation.call(
        this,
        logicalId,
        allocationId,
        properties
      );
      if (freed === 'not-ours') throw error;
      try {
        // The disassociation can briefly lag the release, so retry that one refusal.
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
    if (this.isNotFoundError(error)) {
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

const EIP_IN_USE_NAMES: ReadonlySet<string> = new Set(['InvalidIPAddress.InUse']);
const EIP_RELEASE_AFTER_DISASSOCIATE_ATTEMPTS = 5;

type EipFreed = 'disassociated' | 'gone' | 'not-ours';

async function disassociateOwnAssociation(
  this: EC2Provider,
  logicalId: string,
  allocationId: string | undefined,
  properties: Record<string, unknown> | undefined
): Promise<EipFreed> {
  const instanceId = properties?.['InstanceId'];
  if (typeof instanceId !== 'string' || instanceId === '' || !allocationId) return 'not-ours';
  let address: Address | undefined;
  try {
    const described = await this.ec2Client.send(
      new DescribeAddressesCommand({ AllocationIds: [allocationId] })
    );
    address = described.Addresses?.[0];
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read EIP ${logicalId} (${allocationId}) to disassociate it: ${error instanceof Error ? error.name : 'unknown error'}`
    );
    return 'not-ours';
  }
  if (!address) return 'not-ours';
  if (!address.AssociationId) return 'gone';
  if (address.InstanceId !== instanceId) return 'not-ours';
  this.logger.debug(
    safeMsg`Disassociating EIP ${logicalId} (${allocationId}) from its instance before release`
  );
  // go-to-k/cdkd#8837: no disassociate once the deadline fired during the read.
  throwIfDeadlineExpired();
  try {
    await this.ec2Client.send(
      new DisassociateAddressCommand({ AssociationId: address.AssociationId })
    );
  } catch (error) {
    // Not-found counts as disassociated by cdkd: an SDK retry can see it after the first attempt
    // landed.
    if (!isNamedError(error, EIP_ASSOCIATION_NOT_FOUND_NAMES)) throw error;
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
