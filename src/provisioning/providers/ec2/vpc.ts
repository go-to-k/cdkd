import {
  CreateVpcCommand,
  DeleteVpcCommand,
  ModifyVpcAttributeCommand,
  ModifyVpcTenancyCommand,
  GetIpamPoolAllocationsCommand,
  DescribeVpcsCommand,
  DescribeSecurityGroupsCommand,
  DescribeNetworkAclsCommand,
  type EC2Client,
  type Tenancy,
  type CreateVpcCommandOutput,
  type VpcEncryptionControlConfiguration,
  type VpcEncryptionControlMode,
  type VpcEncryptionControlExclusionStateInput,
} from '@aws-sdk/client-ec2';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
  configStringRefusal,
} from '../../config-shape.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { definedAttributes } from '../../attribute-map.js';
import { replayedSendWindow } from '../ambiguous-create.js';
import { MAX_ORPHAN_LIST_PAGES } from '../orphan-report.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import {
  IPAM_POOL_ID_PATTERN,
  IPAM_POOL_NOT_FOUND_NAMES,
  VPC_CREATE_ONLY_SENT,
  VPC_ENCRYPTION_CONTROL_EXCLUSIONS,
  VPC_NOT_FOUND_NAMES,
  type VpcOrphanMatch,
  createVpcLatch,
  ec2IdsCreatedByThisProcess,
  isNamedError,
  replayedRecordNote,
  sameCreateOnlySent,
  vpcIpamReleaseWait,
} from './common.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  continueAfterDeadline,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNotGone } from '../../not-gone.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';

/**
 * A malformed value is refused on replay too: CreateVpc always rejects it, and dropping it would
 * allocate the CIDR from elsewhere.
 */
export function readVpcIpamAllocation(
  this: EC2Provider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  context: CreateContext | undefined
): { poolId?: string; netmaskLength?: number } {
  // A blank pool id counts as a value: dropping it would allocate the CIDR from somewhere the
  // template never named.
  const refusal =
    configStringRefusal(properties, 'Ipv4IpamPoolId', '', resourceType) ??
    (properties['Ipv4IpamPoolId'] === ''
      ? `${resourceType}.Ipv4IpamPoolId must not be blank`
      : undefined) ??
    configIntegerRefusal(properties, 'Ipv4NetmaskLength', resourceType, 0, 32);
  if (refusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `${refusal}. The VPC ${logicalId} was not created.${replayedRecordNote(context)}`,
        resourceType,
        logicalId
      )
    );
  }
  const poolId = properties['Ipv4IpamPoolId'];
  const netmaskLength = coerceCfnInteger(properties['Ipv4NetmaskLength']);
  return {
    ...(typeof poolId === 'string' && poolId !== '' && { poolId }),
    ...(netmaskLength !== undefined && { netmaskLength }),
  };
}

/**
 * A malformed block is refused on replay too: dropping it would create the VPC without the
 * declared encryption enforcement.
 */
export function buildVpcEncryptionControl(
  this: EC2Provider,
  value: unknown,
  resourceType: string,
  logicalId: string,
  context: CreateContext | undefined
): VpcEncryptionControlConfiguration | undefined {
  if (value === undefined || value === null) return undefined;
  const path = `${resourceType} VpcEncryptionControl`;
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        `${reason}. The VPC ${logicalId} was not created.${replayedRecordNote(context)}`,
        resourceType,
        logicalId
      )
    );
  };
  const containerRefusal = configStringRefusal(value, 'Mode', '', path);
  if (containerRefusal !== undefined) return refuse(containerRefusal);
  const block = value as Record<string, unknown>;
  const mode = block['Mode'];
  if (mode === '') return refuse(`${path}.Mode must not be blank`);
  const config: VpcEncryptionControlConfiguration = {
    Mode: typeof mode === 'string' ? (mode as VpcEncryptionControlMode) : undefined,
  };
  for (const key of VPC_ENCRYPTION_CONTROL_EXCLUSIONS) {
    const memberRefusal = configStringRefusal(block, key, '', path);
    if (memberRefusal !== undefined) return refuse(memberRefusal);
    const member = block[key];
    if (typeof member === 'string' && member !== '') {
      config[key] = member as VpcEncryptionControlExclusionStateInput;
    }
  }
  return config;
}

function vpcDnsBooleanRefusal(
  properties: Record<string, unknown>,
  resourceType: string
): string | undefined {
  return (
    configBooleanRefusal(properties, 'EnableDnsHostnames', resourceType) ??
    configBooleanRefusal(properties, 'EnableDnsSupport', resourceType)
  );
}

/** Must make no AWS call: a destroy-then-create replacement runs it before deleting the old VPC. */
export function createVpcPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  cidrBlock: string | undefined;
  ipamAllocation: { poolId?: string; netmaskLength?: number };
  encryptionControl: VpcEncryptionControlConfiguration | undefined;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const dnsRefusal = vpcDnsBooleanRefusal(properties, resourceType);
  if (dnsRefusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `${dnsRefusal}. The VPC ${logicalId} was not created.`,
        resourceType,
        logicalId
      )
    );
  }

  const cidrBlock = properties['CidrBlock'] as string | undefined;
  const ipamAllocation = this.readVpcIpamAllocation(properties, resourceType, logicalId, context);
  if (!cidrBlock && ipamAllocation.poolId === undefined) {
    throw new ProvisioningError(
      `CidrBlock or Ipv4IpamPoolId is required for VPC ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const encryptionControl = this.buildVpcEncryptionControl(
    properties['VpcEncryptionControl'],
    resourceType,
    logicalId,
    context
  );
  return { desiredTags, cidrBlock, ipamAllocation, encryptionControl };
}

export async function createVpc(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating VPC ${logicalId}`);
  const { desiredTags, cidrBlock, ipamAllocation, encryptionControl } = this.createVpcPreflight(
    logicalId,
    resourceType,
    properties,
    context
  );
  const orphanMatch: VpcOrphanMatch = cidrBlock
    ? { cidrBlock }
    : { ipamPoolId: ipamAllocation.poolId! };

  let leftBehindId: string | undefined;
  try {
    const createClient = await this.getCreateClient();
    const orphanWindow = createVpcLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanVpcs(
        logicalId,
        orphanMatch,
        desiredTags,
        orphanWindow,
        context
      );
    }
    const attemptStartMs = Date.now();
    let response: CreateVpcCommandOutput;
    let tagsApplied: boolean;
    try {
      ({ response, tagsApplied } = await this.sendTaggedCreate(
        logicalId,
        'vpc',
        desiredTags,
        (TagSpecifications) =>
          createClient.send(
            new CreateVpcCommand({
              ...(cidrBlock ? { CidrBlock: cidrBlock } : {}),
              ...(ipamAllocation.poolId !== undefined && {
                Ipv4IpamPoolId: ipamAllocation.poolId,
              }),
              ...(ipamAllocation.netmaskLength !== undefined && {
                Ipv4NetmaskLength: ipamAllocation.netmaskLength,
              }),
              ...(encryptionControl !== undefined && { VpcEncryptionControl: encryptionControl }),
              InstanceTenancy: (properties['InstanceTenancy'] as Tenancy) ?? undefined,
              ...(TagSpecifications && { TagSpecifications }),
            })
          )
      ));
    } catch (error) {
      createVpcLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const vpcId = response.Vpc!.VpcId!;
    ec2IdsCreatedByThisProcess.add(vpcId);
    reportCreatedResource(logicalId, resourceType, vpcId);
    const vpcReplayWindow = replayedSendWindow(response, attemptStartMs);
    if (vpcReplayWindow !== undefined) {
      await this.reportPossibleOrphanVpcs(
        logicalId,
        orphanMatch,
        desiredTags,
        vpcReplayWindow,
        context
      );
    }

    // Delete the VPC if wiring fails: state never records it, and every CreateVpc returns a new
    // id.
    let defaultSgId: string | undefined;
    let defaultNetworkAclId: string | undefined;
    try {
      if (coerceCfnBoolean(properties['EnableDnsHostnames']) === true) {
        await this.ec2Client.send(
          new ModifyVpcAttributeCommand({
            VpcId: vpcId,
            EnableDnsHostnames: { Value: true },
          })
        );
      }

      if (coerceCfnBoolean(properties['EnableDnsSupport']) === false) {
        await this.ec2Client.send(
          new ModifyVpcAttributeCommand({
            VpcId: vpcId,
            EnableDnsSupport: { Value: false },
          })
        );
      }

      if (!tagsApplied)
        await this.applyTags(vpcId, desiredTags, logicalId, maskerOrIdentity(context?.maskSecrets));

      await this.ec2Client.send(new DescribeVpcsCommand({ VpcIds: [vpcId] }));

      try {
        const sgResponse = await this.ec2Client.send(
          new DescribeSecurityGroupsCommand({
            Filters: [
              { Name: 'vpc-id', Values: [vpcId] },
              { Name: 'group-name', Values: ['default'] },
            ],
          })
        );
        defaultSgId = sgResponse.SecurityGroups?.[0]?.GroupId;
      } catch {
        this.logger.debug(`Failed to get default SG for VPC ${vpcId}`);
      }

      try {
        const aclResponse = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({
            Filters: [
              { Name: 'vpc-id', Values: [vpcId] },
              { Name: 'default', Values: ['true'] },
            ],
          })
        );
        defaultNetworkAclId = aclResponse.NetworkAcls?.[0]?.NetworkAclId;
      } catch {
        this.logger.debug(safeMsg`Failed to get default network ACL for VPC ${vpcId}`);
      }
    } catch (innerError) {
      try {
        // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
        await continueAfterDeadline(async () => {
          await this.ec2Client.send(new DeleteVpcCommand({ VpcId: vpcId }));
          retractCreatedResource(logicalId, resourceType, vpcId);
          this.logger.debug(
            `Cleaned up partially-created VPC ${logicalId} (${vpcId}) after wiring failure`
          );
        });
      } catch (cleanupError) {
        leftBehindId = vpcId;
        const cleanupHead = `Failed to clean up partially-created VPC ${logicalId} (${vpcId}): `;
        this.logger.warn(
          `${cleanupHead}${this.warnFailureSentence(cleanupHead, cleanupError, maskerOrIdentity(context?.maskSecrets))} Manual deletion may be required before the next deploy: ${pasteableAwsCommand()`aws ec2 delete-vpc --vpc-id ${vpcId}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    this.logger.debug(`Successfully created VPC ${logicalId}: ${vpcId}`);

    return {
      physicalId: vpcId,
      attributes: definedAttributes({
        VpcId: vpcId,
        CidrBlock: cidrBlock || response.Vpc?.CidrBlock,
        DefaultSecurityGroup: defaultSgId,
        DefaultNetworkAcl: defaultNetworkAclId,
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create VPC ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (leftBehindId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindId);
      // Non-retryable: CreateVpc has no name or token, so a retry would make another VPC.
      markNonRetryable(thrown);
    }
    throw thrown;
  }
}

export const VPC_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = VPC_CREATE_ONLY_SENT.map(
  (key): ImmutableProperty => ({ key, same: (a, b) => sameCreateOnlySent(key, a, b) })
);

const VPC_SHARED_GUARD_PROPERTIES = VPC_IMMUTABLE_PROPERTIES.filter(
  (spec) => spec.key === 'Ipv4IpamPoolId'
);

export async function updateVpc(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  return warnImmutablesKeptOnRevert(
    VPC_SHARED_GUARD_PROPERTIES,
    properties,
    previousProperties,
    context,
    { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
    () =>
      updateVpcInPlace.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      )
  );
}

async function updateVpcInPlace(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating VPC ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const dnsRefusal = vpcDnsBooleanRefusal(properties, resourceType);
  if (dnsRefusal !== undefined) {
    if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
      this.logger.warn(safeMsg`${dnsRefusal}. cdkd leaves the live value as it is.`);
    } else {
      throw markNonRetryable(
        new ProvisioningError(
          `${dnsRefusal}. The VPC ${logicalId} was not updated.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
  }

  try {
    // default to dedicated tenancy needs replacement (ModifyVpcTenancy only goes to default);
    // absent means default.
    const tenancyOf = (v: unknown): string => (v == null ? 'default' : String(v));
    const newTenancy = tenancyOf(properties['InstanceTenancy']);
    const oldTenancy = tenancyOf(previousProperties['InstanceTenancy']);
    if (newTenancy !== oldTenancy && newTenancy !== 'default') {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        'destroy + redeploy the VPC (and the resources that depend on it). AWS changes InstanceTenancy in place only to default, and CloudFormation creates a new VPC for this change'
      );
    }
    // Ipv4IpamPoolId has no readback, so a revert's AWS-side bag never carries it.
    const createOnlyChanged = VPC_IMMUTABLE_PROPERTIES.filter((spec) =>
      spec.key === 'Ipv4IpamPoolId'
        ? immutablePropertyChange(spec, properties, previousProperties, context) !== undefined
        : !sameCreateOnlySent(spec.key, properties[spec.key], previousProperties[spec.key])
    ).map((spec) => spec.key);
    if (createOnlyChanged.length > 0) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `destroy + redeploy the VPC (and the resources that depend on it). ${createOnlyChanged.join(', ')} can be set only when the VPC is created, and CloudFormation creates a new VPC for this change`
      );
    }

    const asBool = coerceCfnBoolean;

    const newDnsHostnames = asBool(properties['EnableDnsHostnames']);
    const oldDnsHostnames = asBool(previousProperties['EnableDnsHostnames']);
    if (newDnsHostnames !== undefined && newDnsHostnames !== oldDnsHostnames) {
      await this.ec2Client.send(
        new ModifyVpcAttributeCommand({
          VpcId: physicalId,
          EnableDnsHostnames: { Value: newDnsHostnames },
        })
      );
    }

    const newDnsSupport = asBool(properties['EnableDnsSupport']);
    const oldDnsSupport = asBool(previousProperties['EnableDnsSupport']);
    if (newDnsSupport !== undefined && newDnsSupport !== oldDnsSupport) {
      await this.ec2Client.send(
        new ModifyVpcAttributeCommand({
          VpcId: physicalId,
          EnableDnsSupport: { Value: newDnsSupport },
        })
      );
    }

    if (newTenancy !== oldTenancy) {
      await this.ec2Client.send(
        new ModifyVpcTenancyCommand({ VpcId: physicalId, InstanceTenancy: 'default' })
      );
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskerOrIdentity(context?.maskSecrets)
    );

    this.logger.debug(`Successfully updated VPC ${logicalId}`);

    // No attributes: a returned map REPLACES the record and would erase the defaults.
    return { physicalId, wasReplaced: false };
  } catch (error) {
    // Rethrow CdkdError as is: the deploy engine matches the InstanceTenancy refusal by class.
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update VPC ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteVpc(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext,
  properties?: Record<string, unknown>
): Promise<void> {
  this.logger.debug(`Deleting VPC ${logicalId}: ${physicalId}`);

  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.ec2Client.send(new DeleteVpcCommand({ VpcId: physicalId }));
      this.logger.debug(`Successfully deleted VPC ${logicalId}`);
      await this.waitForVpcIpamRelease(physicalId, resourceType, properties, context);
      return;
    } catch (error) {
      if (
        this.isNotFoundError(error) &&
        (context?.failedCreateOrphan !== true || isNamedError(error, VPC_NOT_FOUND_NAMES))
      ) {
        const clientRegion = await this.ec2Client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        if (context?.failedCreateOrphan === true) {
          this.logger.info(
            safeMsg`  VPC ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          this.logger.debug(`VPC ${physicalId} does not exist, skipping deletion`);
        }
        return;
      }
      const msg = describeAwsFailure(error).detail;
      let stoppedByDeadline = false;
      if (
        (msg.includes('DependencyViolation') || msg.includes('has dependencies')) &&
        attempt < maxAttempts
      ) {
        this.logger.debug(
          `VPC ${physicalId} has dependencies (attempt ${attempt}/${maxAttempts}), retrying in ${attempt * 5}s...`
        );
        if (await sleepWithinDeadline(attempt * 5000)) continue;
        stoppedByDeadline = true;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapDeleteError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete VPC ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      if (stoppedByDeadline) markNotGone(failure);
      throw failure;
    }
  }
}

export interface IpamReleaseWaiter {
  readonly ec2Client: EC2Client;
  readonly logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
  };
}

/**
 * IPAM allocations outlive DeleteVpc and block deprovisioning the pool CIDR, so wait. A timeout,
 * Ctrl-C or unreadable listing warns and returns.
 */
export async function waitForVpcIpamRelease(
  this: EC2Provider,
  vpcId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): Promise<void> {
  await vpcIpamReleaseWaitWith(this, vpcId, resourceType, properties, context);
}

export async function vpcIpamReleaseWaitWith(
  waiter: IpamReleaseWaiter,
  vpcId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): Promise<void> {
  await ipamAllocationReleaseWaitWith(
    waiter,
    [properties?.['Ipv4IpamPoolId']],
    vpcId,
    'VPC',
    'AWS can take about 18 minutes',
    resourceType,
    context
  );
}

export async function waitForIpamAllocationRelease(
  this: EC2Provider,
  poolIds: readonly unknown[],
  resourceId: string,
  noun: string,
  expectedDuration: string,
  resourceType: string,
  context: DeleteContext | undefined
): Promise<void> {
  await ipamAllocationReleaseWaitWith(
    this,
    poolIds,
    resourceId,
    noun,
    expectedDuration,
    resourceType,
    context
  );
}

async function ipamAllocationReleaseWaitWith(
  waiter: IpamReleaseWaiter,
  poolIds: readonly unknown[],
  resourceId: string,
  noun: string,
  expectedDuration: string,
  resourceType: string,
  context: DeleteContext | undefined
): Promise<void> {
  const pending = new Set(
    poolIds.filter(
      (poolId): poolId is string => typeof poolId === 'string' && IPAM_POOL_ID_PATTERN.test(poolId)
    )
  );
  if (pending.size === 0) return;
  const mask = maskerOrIdentity(context?.maskSecrets);
  const pools = [...pending].join(' and ');
  const plural = pending.size > 1;
  waiter.logger.info(
    mask(
      plural
        ? safeMsg`  Waiting for IPAM pools ${pools} to release the allocations of deleted ${noun} ${resourceId}; ${expectedDuration}, and the pool CIDRs cannot be deprovisioned before then`
        : safeMsg`  Waiting for IPAM pool ${pools} to release the allocation of deleted ${noun} ${resourceId}; ${expectedDuration}, and the pool CIDR cannot be deprovisioned before then`
    )
  );
  const poolState = async (poolId: string): Promise<'allocated' | 'released' | 'unknown'> => {
    try {
      let token: string | undefined;
      let pages = 0;
      do {
        const page = await waiter.ec2Client.send(
          new GetIpamPoolAllocationsCommand({ IpamPoolId: poolId, NextToken: token })
        );
        if ((page.IpamPoolAllocations ?? []).some((a) => a.ResourceId === resourceId)) {
          return 'allocated';
        }
        token = page.NextToken;
        pages++;
      } while (token && pages < MAX_ORPHAN_LIST_PAGES);
      return token ? 'unknown' : 'released';
    } catch (error) {
      if (isNamedError(error, IPAM_POOL_NOT_FOUND_NAMES)) return 'released';
      throw error;
    }
  };
  await waitForGoneAfterDelete({
    what: mask(
      plural
        ? `the IPAM pool ${pools} allocations of ${noun} ${resourceId}`
        : `the IPAM pool ${pools} allocation of ${noun} ${resourceId}`
    ),
    resourceType,
    consequence: plural
      ? 'AWS releases the allocations on its side; until it does, each pool refuses to deprovision its CIDR ("The CIDR has one or more allocations."), so re-run the destroy if it stops there.'
      : 'AWS releases the allocation on its side; until it does, the pool refuses to deprovision its CIDR ("The CIDR has one or more allocations."), so re-run the destroy if it stops there.',
    describe: async () => {
      let truncated = false;
      for (const poolId of [...pending]) {
        const state = await poolState(poolId);
        if (state === 'allocated') return 'allocated';
        if (state === 'released') pending.delete(poolId);
        else truncated = true;
      }
      return truncated ? 'unknown (allocation listing truncated)' : undefined;
    },
    logger: waiter.logger,
    pollIntervalMs: vpcIpamReleaseWait.pollIntervalMs,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, vpcIpamReleaseWait.maxWaitMs),
  });
}

export async function getVpcAttribute(
  this: EC2Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  try {
    switch (attributeName) {
      case 'DefaultNetworkAcl': {
        const resp = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({
            Filters: [
              { Name: 'vpc-id', Values: [physicalId] },
              { Name: 'default', Values: ['true'] },
            ],
          })
        );
        return resp.NetworkAcls?.[0]?.NetworkAclId;
      }
      case 'DefaultSecurityGroup': {
        const resp = await this.ec2Client.send(
          new DescribeSecurityGroupsCommand({
            Filters: [
              { Name: 'vpc-id', Values: [physicalId] },
              { Name: 'group-name', Values: ['default'] },
            ],
          })
        );
        return resp.SecurityGroups?.[0]?.GroupId;
      }
      default: {
        const response = await this.ec2Client.send(
          new DescribeVpcsCommand({ VpcIds: [physicalId] })
        );
        const vpc = response.Vpcs?.[0];
        if (!vpc) return undefined;

        switch (attributeName) {
          case 'CidrBlock':
            return vpc.CidrBlock;
          case 'Ipv6CidrBlocks':
            return (
              vpc.Ipv6CidrBlockAssociationSet?.filter(
                (a) => a.Ipv6CidrBlockState?.State === 'associated'
              ).map((a) => a.Ipv6CidrBlock) || []
            );
          case 'CidrBlockAssociations':
            return vpc.CidrBlockAssociationSet?.map((a) => a.AssociationId) || [];
          default:
            return undefined;
        }
      }
    }
  } catch {
    return undefined;
  }
}

export const vpcMethods = {
  readVpcIpamAllocation,
  buildVpcEncryptionControl,
  createVpcPreflight,
  createVpc,
  updateVpc,
  deleteVpc,
  waitForVpcIpamRelease,
  waitForIpamAllocationRelease,
  getVpcAttribute,
};
