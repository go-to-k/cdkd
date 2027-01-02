import {
  CreateNatGatewayCommand,
  DeleteNatGatewayCommand,
  DescribeNatGatewaysCommand,
  waitUntilNatGatewayAvailable,
  waitUntilNatGatewayDeleted,
  type AvailabilityMode,
  type NatGateway,
  AssociateNatGatewayAddressCommand,
  DisassociateNatGatewayAddressCommand,
} from '@aws-sdk/client-ec2';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  NAT_ADDRESS_SETTLE_DELAY_MS,
  NAT_ADDRESS_SETTLE_POLLS,
  NAT_ADDRESS_UNLISTED_POLLS,
  type NatZoneAddressPlan,
  natAddressHeld,
  natGatewayAttributes,
  planNatZoneAddressUpdate,
  readNatZoneAddresses,
} from './nat-support.js';
import { isGoneAnswer } from './gone-answer.js';
import type { EC2Provider } from '../ec2-provider.js';
import { sdkWaitPolls, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import {
  deadlineWaiterConfig,
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

/** Must make no AWS call: replacement runs it before deleting the old gateway. */
export function createNatGatewayPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): {
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  subnetId: string | undefined;
  zoneAddresses: Exclude<ReturnType<typeof readNatZoneAddresses>, { kind: 'unusable' }>;
} {
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const regional = properties['AvailabilityMode'] === 'regional';
  const subnetId = properties['SubnetId'] as string | undefined;
  if (!subnetId && !regional) {
    throw new ProvisioningError(
      `SubnetId is required for NatGateway ${logicalId} (a regional NAT gateway, AvailabilityMode: regional, takes VpcId instead)`,
      resourceType,
      logicalId
    );
  }
  const zoneAddresses = readNatZoneAddresses(properties['AvailabilityZoneAddresses']);
  if (zoneAddresses.kind === 'unusable') {
    throw new ProvisioningError(
      `AvailabilityZoneAddresses of NatGateway ${logicalId} ${zoneAddresses.reason}; each entry needs AvailabilityZone or AvailabilityZoneId and a non-empty AllocationIds list`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, subnetId, zoneAddresses };
}

export async function createNatGateway(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating NatGateway ${logicalId}`);
  const { desiredTags, subnetId, zoneAddresses } = this.createNatGatewayPreflight(
    logicalId,
    resourceType,
    properties
  );

  // Release the token only on success: a retry must get the same gateway, not create a second.
  const natGatewayToken = acquireIdempotencyToken({
    scope: 'CreateNatGateway',
    logicalId,
  });

  let createdId: string | undefined;
  try {
    const { response, tagsApplied } = await this.sendTaggedCreate(
      logicalId,
      'natgateway',
      desiredTags,
      (TagSpecifications) =>
        this.ec2Client.send(
          new CreateNatGatewayCommand({
            ...(TagSpecifications && { TagSpecifications }),
            ClientToken: natGatewayToken.value,
            SubnetId: subnetId,
            AvailabilityMode: properties['AvailabilityMode'] as AvailabilityMode | undefined,
            VpcId: properties['VpcId'] as string | undefined,
            ...(zoneAddresses.kind === 'usable' && {
              AvailabilityZoneAddresses: zoneAddresses.entries.map((entry) => ({
                AvailabilityZone: entry.availabilityZone,
                AvailabilityZoneId: entry.availabilityZoneId,
                AllocationIds: entry.allocationIds,
              })),
            }),
            AllocationId: properties['AllocationId'] as string | undefined,
            ConnectivityType:
              (properties['ConnectivityType'] as 'public' | 'private' | undefined) ?? undefined,
            PrivateIpAddress: properties['PrivateIpAddress'] as string | undefined,
            SecondaryAllocationIds: properties['SecondaryAllocationIds'] as string[] | undefined,
            SecondaryPrivateIpAddresses: properties['SecondaryPrivateIpAddresses'] as
              | string[]
              | undefined,
            SecondaryPrivateIpAddressCount: properties['SecondaryPrivateIpAddressCount'] as
              | number
              | undefined,
          })
        )
    );
    const natGatewayId = response.NatGateway!.NatGatewayId!;
    createdId = natGatewayId;
    reportCreatedResource(logicalId, resourceType, natGatewayId);

    if (!tagsApplied)
      await this.applyTags(
        natGatewayId,
        desiredTags,
        logicalId,
        maskerOrIdentity(context?.maskSecrets)
      );

    let described: NatGateway | undefined;
    if (process.env['CDKD_NO_WAIT'] !== 'true') {
      this.logger.debug(`Waiting for NatGateway ${natGatewayId} to reach available state...`);
      const waited = await waitUntilNatGatewayAvailable(
        deadlineWaiterConfig({
          client: this.ec2Client,
          maxWaitTime: sdkWaiterSeconds('AWS::EC2::NatGateway', 15 * 60 * 1000, 5),
          minDelay: 5,
          maxDelay: 10,
        }),
        { NatGatewayIds: [natGatewayId] }
      );
      described = (waited.reason as { NatGateways?: NatGateway[] } | undefined)?.NatGateways?.find(
        (g) => g.NatGatewayId === natGatewayId
      );
      this.logger.debug(`NatGateway ${natGatewayId} is available`);
    } else {
      this.logger.debug(
        `NatGateway ${natGatewayId} created (skipping available-state wait per --no-wait)`
      );
      deferReadiness(logicalId, resourceType, natGatewayId, (signal) =>
        waitUntilNatGatewayAvailable(
          deadlineWaiterConfig(
            {
              client: this.ec2Client,
              maxWaitTime: sdkWaiterSeconds('AWS::EC2::NatGateway', 15 * 60 * 1000, 5),
              minDelay: 5,
              maxDelay: 10,
            },
            signal
          ),
          { NatGatewayIds: [natGatewayId] }
        )
      );
    }

    this.logger.debug(`Successfully created NatGateway ${logicalId}: ${natGatewayId}`);

    natGatewayToken.release();
    return {
      physicalId: natGatewayId,
      attributes: {
        ...natGatewayAttributes(response.NatGateway ?? {}),
        ...(described !== undefined && natGatewayAttributes(described)),
        NatGatewayId: natGatewayId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create NatGateway ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdId);
    }
    throw thrown;
  }
}

export async function updateNatGateway(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(safeMsg`Updating NatGateway ${logicalId}: ${physicalId}`);
  // An empty zone list is no zone list on either side; adding or removing a real one is refused below.
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');
  previousProperties = withoutRefusedEmptyLists(resourceType, previousProperties, 'create');
  const refuse = (property: string): never => {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `destroy + redeploy the NatGateway (and the dependent Routes). cdkd cannot change ${property} of an existing NAT gateway`
    );
  };
  // Create-only keys count as changed only when both sides have a value: drift --revert bags carry
  // undeclared readback keys.
  for (const key of [
    'SubnetId',
    'ConnectivityType',
    'AllocationId',
    'PrivateIpAddress',
    'AvailabilityMode',
    'VpcId',
  ]) {
    const next = properties[key];
    const prev = previousProperties[key];
    if (next !== undefined && prev !== undefined && JSON.stringify(next) !== JSON.stringify(prev)) {
      refuse(key);
    }
  }
  if (
    previousProperties['AvailabilityZoneAddresses'] == null &&
    properties['AvailabilityZoneAddresses'] != null
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      'destroy + redeploy the NatGateway (and the dependent Routes). Adding AvailabilityZoneAddresses to a gateway created without it replaces the gateway'
    );
  }
  for (const key of [
    'SecondaryAllocationIds',
    'SecondaryPrivateIpAddresses',
    'SecondaryPrivateIpAddressCount',
  ]) {
    if (JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])) {
      refuse(key);
    }
  }

  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const mask = maskerOrIdentity(context?.maskSecrets);

  try {
    // Plan addresses before the first mutating call, so a refusal leaves the gateway untouched.
    let zonePlan: NatZoneAddressPlan | undefined;
    if (
      JSON.stringify(properties['AvailabilityZoneAddresses']) !==
      JSON.stringify(previousProperties['AvailabilityZoneAddresses'])
    ) {
      zonePlan = await this.planNatGatewayZoneAddresses(
        logicalId,
        physicalId,
        resourceType,
        properties['AvailabilityZoneAddresses']
      );
    }

    if (zonePlan !== undefined) {
      await this.applyNatGatewayZoneAddresses(logicalId, physicalId, resourceType, zonePlan);
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      mask
    );
    this.logger.debug(safeMsg`Successfully updated NatGateway ${logicalId}`);
    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update NatGateway ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function planNatGatewayZoneAddresses(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  rawDesired: unknown
): Promise<NatZoneAddressPlan | undefined> {
  const desired = readNatZoneAddresses(rawDesired);
  if (desired.kind === 'unusable') {
    throw markNonRetryable(
      new ProvisioningError(
        `AvailabilityZoneAddresses of NatGateway ${logicalId} ${desired.reason}; each entry needs AvailabilityZone or AvailabilityZoneId and a non-empty AllocationIds list`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (desired.kind === 'absent') {
    throw markNonRetryable(
      new ProvisioningError(
        `NatGateway ${logicalId} cannot drop AvailabilityZoneAddresses: a regional NAT gateway created with explicit zones does not return to automatic zone expansion, and CloudFormation refuses the same update. Keep at least one zone declared, or rename the logical id or change a create-only property to replace the gateway`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const response = await this.ec2Client.send(
    new DescribeNatGatewaysCommand({ NatGatewayIds: [physicalId] })
  );
  const gateway = response.NatGateways?.find((g) => g.NatGatewayId === physicalId);
  if (gateway === undefined) {
    throw new ProvisioningError(
      `NatGateway ${logicalId} (${physicalId}) was not returned by DescribeNatGateways, so its addresses cannot be updated`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const plan = planNatZoneAddressUpdate(desired.entries, gateway.NatGatewayAddresses ?? []);
  // The vpc-nat-gateway fixture reads these --verbose log lines.
  for (const d of plan.disassociate) {
    const status =
      gateway.NatGatewayAddresses?.find((x) => x.AllocationId === d.allocationId)?.Status ??
      'unknown';
    this.logger.debug(
      safeMsg`NatGateway ${physicalId} plans to release ${d.allocationId} (live status ${status})`
    );
  }
  for (const id of plan.awaitingRelease) {
    this.logger.debug(
      safeMsg`NatGateway ${physicalId} plans to associate ${id}, which AWS is still releasing`
    );
  }
  if (plan.moved.length > 0) {
    throw markNonRetryable(
      new ProvisioningError(
        `NatGateway ${logicalId} declares ${plan.moved.join(', ')} in a different zone from the one that holds it; cdkd does not move an Elastic IP between zones in one update. Remove it from AvailabilityZoneAddresses in one deploy and add it to the new zone in the next`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return plan;
}

/** Associate before releasing: AWS refuses a release that leaves the gateway without an address. */
export async function applyNatGatewayZoneAddresses(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  plan: NatZoneAddressPlan
): Promise<void> {
  // One poll budget for all waits of this update, so their sum fits the default 30-minute resource
  // timeout.
  const budget = {
    polls: sdkWaitPolls(
      'AWS::EC2::NatGateway',
      NAT_ADDRESS_SETTLE_POLLS,
      NAT_ADDRESS_SETTLE_DELAY_MS
    ),
    total: 0,
  };
  budget.total = budget.polls;
  if (plan.awaitingRelease.length > 0) {
    const ids = new Set(plan.awaitingRelease);
    await this.pollNatGateway(
      logicalId,
      physicalId,
      resourceType,
      budget,
      `the release of ${plan.awaitingRelease.join(', ')}`,
      'nothing was associated or released',
      (gateway) =>
        (gateway.NatGatewayAddresses ?? []).some(
          (a) =>
            typeof a.AllocationId === 'string' &&
            ids.has(a.AllocationId) &&
            a.Status === 'disassociating'
        )
          ? 'wait'
          : 'done'
    );
  }
  for (const entry of plan.associate) {
    throwIfDeadlineExpired();
    await this.ec2Client.send(
      new AssociateNatGatewayAddressCommand({
        NatGatewayId: physicalId,
        AllocationIds: entry.allocationIds,
        AvailabilityZone: entry.availabilityZone,
        AvailabilityZoneId: entry.availabilityZoneId,
      })
    );
  }
  if (plan.disassociate.length === 0) return;

  let associationIds = plan.disassociate
    .map((d) => d.associationId)
    .filter((id): id is string => id !== undefined);
  const unassociated = plan.disassociate.filter((d) => d.associationId === undefined);
  if (unassociated.length > 0) {
    const targets = new Set(unassociated.map((d) => d.allocationId));
    const gateway = await this.pollNatGateway(
      logicalId,
      physicalId,
      resourceType,
      budget,
      `the association of ${unassociated.map((d) => d.allocationId).join(', ')} before releasing it`,
      'the release was not sent',
      (gw) =>
        (gw.NatGatewayAddresses ?? []).some(
          (a) =>
            typeof a.AllocationId === 'string' &&
            targets.has(a.AllocationId) &&
            natAddressHeld(a) &&
            !(a.Status === 'succeeded' && typeof a.AssociationId === 'string')
        )
          ? 'wait'
          : 'done'
    );
    for (const a of gateway.NatGatewayAddresses ?? []) {
      if (
        typeof a.AllocationId === 'string' &&
        targets.has(a.AllocationId) &&
        natAddressHeld(a) &&
        typeof a.AssociationId === 'string'
      ) {
        associationIds.push(a.AssociationId);
      }
    }
    associationIds = [...new Set(associationIds)];
  }
  if (associationIds.length === 0) return;

  if (!plan.keptSettled) {
    const releasing = new Set(plan.disassociate.map((d) => d.allocationId));
    const added = plan.associate.flatMap((e) => e.allocationIds);
    let unlisted = 0;
    await this.pollNatGateway(
      logicalId,
      physicalId,
      resourceType,
      budget,
      'an address the template keeps to associate before releasing the last associated one',
      'the release was not sent',
      (gw) => {
        const kept = (gw.NatGatewayAddresses ?? []).filter(
          (a) => typeof a.AllocationId === 'string' && !releasing.has(a.AllocationId)
        );
        if (kept.some((a) => a.Status === 'succeeded')) return 'done';
        if (kept.some((a) => a.Status === 'associating')) return 'wait';
        // DescribeNatGateways may briefly omit a just-associated address.
        const missing = added.filter((id) => !kept.some((a) => a.AllocationId === id));
        if (missing.length > 0) {
          unlisted++;
          if (unlisted <= NAT_ADDRESS_UNLISTED_POLLS) return 'wait';
          return markNonRetryable(
            new ProvisioningError(
              `NatGateway ${logicalId} does not list ${missing.join(', ')} after associating it, so its last associated address was not released. Check \`aws ec2 describe-nat-gateways --nat-gateway-ids ${physicalId}\` and re-run the deploy`,
              resourceType,
              logicalId,
              physicalId
            )
          );
        }
        const failed = added.filter(
          (id) => kept.find((a) => a.AllocationId === id)?.Status === 'failed'
        );
        return markNonRetryable(
          new ProvisioningError(
            failed.length > 0
              ? `NatGateway ${logicalId} could not associate ${failed.join(', ')}, so its last associated address was not released. Read the failure with \`aws ec2 describe-nat-gateways --nat-gateway-ids ${physicalId}\` and fix the declared Elastic IP`
              : `NatGateway ${logicalId} has no other associated or associating address, so its last associated address was not released. Declare an Elastic IP the gateway can associate`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
    );
  }
  await this.ec2Client.send(
    new DisassociateNatGatewayAddressCommand({
      NatGatewayId: physicalId,
      AssociationIds: associationIds,
    })
  );
}

export async function pollNatGateway(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  budget: { polls: number; total?: number },
  what: string,
  unsent: string,
  decide: (gateway: NatGateway) => 'done' | 'wait' | ProvisioningError
): Promise<NatGateway> {
  this.logger.debug(safeMsg`Waiting for NatGateway ${physicalId}: ${what}...`);
  const watch = startInterruptWatch(`NatGateway ${logicalId} address wait`);
  const reads = waitReads(this.logger, `NatGateway ${logicalId}`, 'ends-on-interrupt');
  try {
    while (budget.polls > 0) {
      budget.polls--;
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const response = await reads.next(() =>
        this.ec2Client.send(new DescribeNatGatewaysCommand({ NatGatewayIds: [physicalId] }))
      );
      if (response === undefined) {
        await this.sleep(NAT_ADDRESS_SETTLE_DELAY_MS);
        continue;
      }
      const gateway = response.NatGateways?.find((g) => g.NatGatewayId === physicalId);
      if (
        gateway === undefined ||
        gateway.State === 'deleting' ||
        gateway.State === 'deleted' ||
        gateway.State === 'failed'
      ) {
        const reason = describeAwsStatusReason(
          { code: gateway?.FailureCode, message: gateway?.FailureMessage },
          ''
        );
        if (reason.redacted) {
          this.logger.debug(safeMsg`NatGateway ${physicalId} failure: ${reason.detail}`);
        }
        throw markNonRetryable(
          new ProvisioningError(
            `NatGateway ${logicalId} (${physicalId}) is ${gateway?.State ?? 'no longer returned by DescribeNatGateways'}, so cdkd stopped waiting for ${what}` +
              (reason.redacted
                ? `. ${reason.summary}`
                : gateway?.FailureCode
                  ? safeMsg` (FailureCode ${gateway.FailureCode})`
                  : ''),
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
      const verdict = decide(gateway);
      if (verdict === 'done') return gateway;
      if (verdict !== 'wait') throw verdict;
      await this.sleep(NAT_ADDRESS_SETTLE_DELAY_MS);
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new ProvisioningError(
      `NatGateway ${logicalId} ran out of its ${((budget.total ?? NAT_ADDRESS_SETTLE_POLLS) * NAT_ADDRESS_SETTLE_DELAY_MS) / 60000}-minute address wait while waiting for ${what}${reads.note()}; ${unsent}. Re-run the deploy once \`aws ec2 describe-nat-gateways --nat-gateway-ids ${physicalId}\` shows its addresses settled`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export async function deleteNatGateway(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting NatGateway ${logicalId}: ${physicalId}`);

  try {
    await this.ec2Client.send(new DeleteNatGatewayCommand({ NatGatewayId: physicalId }));
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  NAT gateway ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`NatGateway ${physicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete NatGateway ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  // Wait even with --no-wait: a `deleting` gateway makes Subnet / IGW / VPC deletes fail with
  // DependencyViolation.
  this.logger.debug(`Waiting for NatGateway ${physicalId} to reach deleted state...`);
  try {
    await waitUntilNatGatewayDeleted(
      deadlineWaiterConfig({
        client: this.ec2Client,
        maxWaitTime: sdkWaiterSeconds('AWS::EC2::NatGateway', 15 * 60 * 1000, 5),
        minDelay: 5,
        maxDelay: 10,
      }),
      { NatGatewayIds: [physicalId] }
    );
  } catch (error) {
    rethrowIfDeadlineStopped(error);
    // Warn, never re-throw: that would block the downstream Subnet / VPC deletes.
    const waitHead = `Wait for NatGateway ${physicalId} deletion did not complete cleanly: `;
    this.logger.warn(
      `${waitHead}${this.warnFailureSentence(waitHead, error, maskerOrIdentity(context?.maskSecrets))} Proceeding with downstream delete steps.`
    );
  }

  this.logger.debug(`Successfully deleted NatGateway ${logicalId}`);
}

export const natGatewayMethods = {
  createNatGatewayPreflight,
  createNatGateway,
  updateNatGateway,
  planNatGatewayZoneAddresses,
  applyNatGatewayZoneAddresses,
  pollNatGateway,
  deleteNatGateway,
};
