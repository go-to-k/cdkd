import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { Subnet } from '@aws-sdk/client-ec2';
import {
  AssociateSubnetCidrBlockCommand,
  DisassociateSubnetCidrBlockCommand,
  DeleteSubnetCommand,
  DescribeNetworkAclsCommand,
  DescribeSubnetsCommand,
  ModifySubnetAttributeCommand,
  type HostnameType,
} from '@aws-sdk/client-ec2';
import {
  deadlineRetrySleep,
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
  runSwap,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { canonicalizeIpv6Cidr } from '../../../utils/ipv6-cidr.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { SUBNET_NOT_FOUND_NAMES, isNamedError } from './common.js';
import {
  AAAA_MEMBER,
  SUBNET_DETACH_BLOCKERS,
  SUBNET_PRIVATE_DNS_MEMBERS,
  type SubnetDetachAttribute,
  type SubnetPrivateDnsField,
  subnetPrivateDnsMemberValue,
} from './subnet-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import { cleanupLambdaEnisInScope } from './lambda-eni-cleanup.js';

export async function updateSubnetIpv6CidrBlock(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  desired: string | undefined,
  recoverOnFailure = true,
  markUnsettled?: UpdateContext['markUnsettled'],
  // A recovery's: the associations it may detach (only the one the failed
  // attempt made); any other is not this run's to remove.
  mayDetach?: (associationId: string) => boolean
): Promise<ReadonlySet<SubnetDetachAttribute>> {
  let response = await this.ec2Client.send(new DescribeSubnetsCommand({ SubnetIds: [physicalId] }));
  let subnet = response.Subnets?.[0];
  for (const pending of subnet?.Ipv6CidrBlockAssociationSet ?? []) {
    const state = pending.Ipv6CidrBlockState?.State;
    if (pending.AssociationId && (state === 'associating' || state === 'disassociating')) {
      await this.waitForSubnetIpv6Association(
        logicalId,
        physicalId,
        resourceType,
        pending.AssociationId,
        state === 'associating' ? 'associated' : 'disassociated'
      );
      response = await this.ec2Client.send(new DescribeSubnetsCommand({ SubnetIds: [physicalId] }));
      subnet = response.Subnets?.[0];
    }
  }
  if (!subnet) {
    throw new ProvisioningError(
      `Subnet ${logicalId} was not returned by DescribeSubnets`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  // Old disassociated entries remain in this array, so never take the first item.
  const current = subnet.Ipv6CidrBlockAssociationSet?.find(
    (association) => association.Ipv6CidrBlockState?.State === 'associated'
  );
  if (current?.Ipv6CidrBlock === desired) return new Set();
  const currentCidr = current?.Ipv6CidrBlock;
  const canonicalCurrent =
    currentCidr === undefined ? undefined : canonicalizeIpv6Cidr(currentCidr);
  if (
    canonicalCurrent !== undefined &&
    desired !== undefined &&
    canonicalCurrent === canonicalizeIpv6Cidr(desired)
  )
    return new Set();
  if (current?.AssociationId && mayDetach !== undefined && !mayDetach(current.AssociationId)) {
    throw new ProvisioningError(
      `Subnet ${logicalId} holds an IPv6 association this update did not make; leaving it alone`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  // EC2 refuses DisassociateSubnetCidrBlock while any SUBNET_DETACH_BLOCKERS attribute is on.
  const cleared = new Set<SubnetDetachAttribute>();
  // What this call changed, recorded once AWS accepted each write: only that
  // is put back on a failure (go-to-k/cdkd#8837).
  let detached = false;
  let attachedId: string | undefined;
  const block = current?.Ipv6CidrBlock;
  const liveSubnet = subnet;
  if (current && !current.AssociationId) {
    throw new ProvisioningError(
      `Subnet ${logicalId} has no IPv6 association ID; retry DescribeSubnets`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  // go-to-k/cdkd#8837: the subnet holds no IPv6 block, and the blockers are
  // off, between the detach and the attach; once a write went out, the
  // attach (or, on a failure, the recovery) runs to its end.
  await runSwap({
    what: `Subnet ${logicalId} IPv6 block change`,
    // The caller turns the cleared attributes back on, then checks.
    callerFinishes: true,
    first: async (accepted) => {
      if (!current?.AssociationId) return;
      for (const blocker of SUBNET_DETACH_BLOCKERS) {
        if (blocker.live(liveSubnet) !== true) continue;
        // EC2 refuses turning auto-assign off on an IPv6-native subnet.
        if (blocker.attribute === 'AssignIpv6AddressOnCreation' && liveSubnet.Ipv6Native === true) {
          continue;
        }
        markUnsettled?.(blocker.unsettledKey);
        await this.ec2Client.send(
          new ModifySubnetAttributeCommand({
            SubnetId: physicalId,
            [blocker.attribute]: { Value: false },
          })
        );
        accepted();
        cleared.add(blocker.attribute);
        await this.waitForSubnetAttribute(physicalId, false, blocker.attribute);
      }
      markUnsettled?.('Ipv6CidrBlock');
      await this.ec2Client.send(
        new DisassociateSubnetCidrBlockCommand({ AssociationId: current.AssociationId })
      );
      accepted();
      detached = true;
      await this.waitForSubnetIpv6Association(
        logicalId,
        physicalId,
        resourceType,
        current.AssociationId,
        'disassociated'
      );
    },
    second: async () => {
      if (desired === undefined) return;
      markUnsettled?.('Ipv6CidrBlock');
      const associated = await this.ec2Client.send(
        new AssociateSubnetCidrBlockCommand({
          SubnetId: physicalId,
          Ipv6CidrBlock: desired,
        })
      );
      attachedId = associated.Ipv6CidrBlockAssociation?.AssociationId;
      if (!attachedId) {
        throw new ProvisioningError(
          `AssociateSubnetCidrBlock returned no association ID for ${logicalId}`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      await this.waitForSubnetIpv6Association(
        logicalId,
        physicalId,
        resourceType,
        attachedId,
        'associated'
      );
    },
    // with no IPv6 block. Recover only the live block this call detached
    // (re-attached only over no association, or the one this call made), and
    // what it turned off for the detach. On Ctrl-C too: it runs with the
    // interrupt deferred, so its own swap and waits finish (each under its own
    // cap); what it could not put back is warned about.
    recover: async () => {
      if (!recoverOnFailure || !(detached || cleared.size > 0)) return;
      const warnRecovery = (): void =>
        this.logger.warn(
          safeMsg`Subnet ${logicalId}: IPv6 association recovery failed; inspect DescribeSubnets and redeploy before using the subnet`
        );
      if (block === undefined) return warnRecovery();
      try {
        if (detached) {
          await this.updateSubnetIpv6CidrBlock(
            logicalId,
            physicalId,
            resourceType,
            block,
            false,
            markUnsettled,
            (id) => id === attachedId
          );
        }
        for (const attribute of cleared) {
          await this.writeSubnetAttribute(physicalId, attribute, true);
        }
      } catch {
        warnRecovery();
      }
    },
  });
  return cleared;
}

/** Association changes are asynchronous; a new block cannot overlap the old one. */
export async function waitForSubnetIpv6Association(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  associationId: string,
  target: 'associated' | 'disassociated'
): Promise<void> {
  const watch = startInterruptWatch(`Subnet ${logicalId} IPv6 association wait`);
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineExpired()) break;
      const response = await this.ec2Client.send(
        new DescribeSubnetsCommand({ SubnetIds: [physicalId] })
      );
      const subnet = response.Subnets?.[0];
      const association = subnet?.Ipv6CidrBlockAssociationSet?.find(
        (item) => item.AssociationId === associationId
      );
      const state = association?.Ipv6CidrBlockState?.State;
      if (subnet && (state === target || (target === 'disassociated' && association === undefined)))
        return;
      if (state === 'failed' || state === 'failing') {
        throw new ProvisioningError(
          `IPv6 association change failed for Subnet ${logicalId}; inspect DescribeSubnets`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      if (attempt < 29)
        await sleepWithinDeadline(
          Math.max(0, Math.min(1000, enclosingDeadlineRemainingMs())),
          (ms) => this.sleep(ms)
        );
    }
    throw markNonRetryable(
      new ProvisioningError(
        `Timed out waiting for Subnet ${logicalId} IPv6 association to be ${target}; inspect DescribeSubnets before retrying`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  } finally {
    watch.dispose();
  }
}

export async function writeSubnetAttribute(
  this: EC2Provider,
  subnetId: string,
  attribute: SubnetDetachAttribute,
  value: boolean
): Promise<void> {
  await this.ec2Client.send(
    new ModifySubnetAttributeCommand({ SubnetId: subnetId, [attribute]: { Value: value } })
  );
  await this.waitForSubnetAttribute(subnetId, value, attribute);
}

export async function applySubnetPrivateDnsOptions(
  this: EC2Provider,
  subnetId: string,
  desired: unknown,
  previous: unknown,
  resend: boolean,
  markUnsettled?: UpdateContext['markUnsettled'],
  pass: 'all' | 'disable' | 'rest' = 'all',
  skipAaaaOn = false
): Promise<void> {
  for (const member of SUBNET_PRIVATE_DNS_MEMBERS) {
    throwIfDeadlineExpired();
    const value = subnetPrivateDnsMemberValue(desired, member);
    if (value === undefined) continue;
    if (skipAaaaOn && member === AAAA_MEMBER && value === true) continue;
    if (pass !== 'all' && (value === false) !== (pass === 'disable')) continue;
    if (!resend && value === subnetPrivateDnsMemberValue(previous, member)) continue;
    markUnsettled?.('PrivateDnsNameOptionsOnLaunch');
    await this.ec2Client.send(
      new ModifySubnetAttributeCommand({
        SubnetId: subnetId,
        ...(member.kind === 'string'
          ? { [member.field]: value as HostnameType }
          : { [member.field]: { Value: value as boolean } }),
      })
    );
    await this.waitForSubnetAttribute(subnetId, value, member.field);
  }
}

/**
 * EC2 Describe is eventually consistent: wait for the write to read back, or the observed-state
 * capture records a stale baseline. Best-effort.
 */
export async function waitForSubnetAttribute(
  this: EC2Provider,
  subnetId: string,
  expected: boolean | string,
  attribute:
    | 'MapPublicIpOnLaunch'
    | 'EnableDns64'
    | 'AssignIpv6AddressOnCreation'
    | SubnetPrivateDnsField = 'MapPublicIpOnLaunch'
): Promise<void> {
  const maxAttempts = 6;
  const read = (subnet: Subnet | undefined): unknown => {
    const dns = SUBNET_PRIVATE_DNS_MEMBERS.find((m) => m.field === attribute);
    if (dns !== undefined) return subnet?.PrivateDnsNameOptionsOnLaunch?.[dns.member];
    return subnet?.[attribute as 'MapPublicIpOnLaunch' | 'EnableDns64'];
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await this.ec2Client.send(new DescribeSubnetsCommand({ SubnetIds: [subnetId] }));
      if (read(resp.Subnets?.[0]) === expected) return;
    } catch (error) {
      this.logger.debug(
        `${attribute} read-back for ${subnetId} failed (attempt ${attempt}/${maxAttempts}): ${describeAwsFailure(error).detail}`
      );
      return;
    }
    if (attempt < maxAttempts) {
      await this.sleep(100 * 2 ** (attempt - 1));
    }
  }
  this.logger.debug(
    `${attribute} update not yet visible on ${subnetId} after ${maxAttempts} reads — the observed-state capture may record the stale value`
  );
}

export async function deleteSubnet(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext,
  properties?: Record<string, unknown>
): Promise<void> {
  this.logger.debug(`Deleting Subnet ${logicalId}: ${physicalId}`);

  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.ec2Client.send(new DeleteSubnetCommand({ SubnetId: physicalId }));
      this.logger.debug(`Successfully deleted Subnet ${logicalId}`);
      // A pool allocation outlives DeleteSubnet by about 19 minutes (IPv4) or 25 (IPv6); both
      // pools share one wait budget.
      await this.waitForIpamAllocationRelease(
        [properties?.['Ipv4IpamPoolId'], properties?.['Ipv6IpamPoolId']],
        physicalId,
        'subnet',
        'AWS can take about 19 minutes, 25 for an IPv6 block',
        resourceType,
        context
      );
      return;
    } catch (error) {
      // A journaled orphan is gone only on EC2's own not-found code; message substring matching
      // would clear a live orphan.
      if (
        this.isNotFoundError(error) &&
        (context?.failedCreateOrphan !== true || isNamedError(error, SUBNET_NOT_FOUND_NAMES))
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
            safeMsg`  Subnet ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          this.logger.debug(`Subnet ${physicalId} does not exist, skipping deletion`);
        }
        return;
      }
      const msg = describeAwsFailure(error).detail;
      const isDependencyError =
        msg.includes('has dependencies') || msg.includes('DependencyViolation');
      if (isDependencyError && attempt < maxAttempts) {
        await this.cleanupSubnetLambdaEnis(physicalId);
        this.logger.debug(
          `Subnet ${physicalId} has dependencies (attempt ${attempt}/${maxAttempts}), retrying in ${attempt * 5}s...`
        );
        await deadlineRetrySleep(attempt * 5000, error);
        continue;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapDeleteError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Subnet ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }
}

export async function cleanupSubnetLambdaEnis(this: EC2Provider, subnetId: string): Promise<void> {
  await cleanupLambdaEnisInScope(this.ec2Client, this.logger, 'cleanupSubnetLambdaEnis', {
    name: 'subnet-id',
    id: subnetId,
  });
}

const DESCRIBED_SUBNET_ATTRIBUTES = new Set([
  'Ipv6CidrBlocks',
  'AvailabilityZone',
  'AvailabilityZoneId',
  'CidrBlock',
  'VpcId',
  'OutpostArn',
  'BlockPublicAccessStates',
]);

/** Values must mirror the deploy resolver's readSubnetAttributeLive. */
export async function getSubnetAttribute(
  this: EC2Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'SubnetId') return physicalId;

  if (attributeName === 'NetworkAclAssociationId') {
    // * and ? are wildcards in EC2 filter values, so validate the id first.
    if (!/^subnet-[0-9a-f]+$/.test(physicalId)) return undefined;
    const resp = await this.ec2Client.send(
      new DescribeNetworkAclsCommand({
        Filters: [{ Name: 'association.subnet-id', Values: [physicalId] }],
      })
    );
    return present(
      resp.NetworkAcls?.flatMap((acl) => acl.Associations ?? []).find(
        (a) => a.SubnetId === physicalId
      )?.NetworkAclAssociationId
    );
  }
  const dotted = attributeName.startsWith('BlockPublicAccessStates.');
  if (!dotted && !DESCRIBED_SUBNET_ATTRIBUTES.has(attributeName)) return undefined;

  let subnet: Subnet | undefined;
  try {
    const response = await this.ec2Client.send(
      new DescribeSubnetsCommand({ SubnetIds: [physicalId] })
    );
    subnet = response.Subnets?.[0];
  } catch (error) {
    if (isNamedError(error, SUBNET_NOT_FOUND_NAMES)) return undefined;
    throw error;
  }
  if (!subnet) return undefined;

  if (dotted) {
    let value: unknown = subnet.BlockPublicAccessStates;
    for (const part of attributeName.split('.').slice(1)) {
      value =
        value !== null && typeof value === 'object' && Object.hasOwn(value, part)
          ? (value as Record<string, unknown>)[part]
          : undefined;
    }
    return present(value);
  }
  if (attributeName === 'Ipv6CidrBlocks') {
    const associations = subnet.Ipv6CidrBlockAssociationSet ?? [];
    const blocks = associations
      .filter((a) => a.Ipv6CidrBlockState?.State === 'associated' && a.Ipv6CidrBlock)
      .map((a) => a.Ipv6CidrBlock as string);
    if (blocks.length > 0) return blocks;
    if (associations.some((a) => a.Ipv6CidrBlockState?.State === 'associating')) {
      throw new Error(subnetIpv6StillAssociating());
    }
    return [];
  }
  return present(subnet[attributeName as keyof typeof subnet]);
}

function subnetIpv6StillAssociating(): string {
  return `the subnet's IPv6 CIDR block is still associating; run ${cdkdRemedy('cdkd orphan')} again once it is associated`;
}

function present(value: unknown): unknown {
  return value === undefined || value === null || value === '' ? undefined : value;
}

export const subnetAttributesMethods = {
  updateSubnetIpv6CidrBlock,
  waitForSubnetIpv6Association,
  writeSubnetAttribute,
  applySubnetPrivateDnsOptions,
  waitForSubnetAttribute,
  deleteSubnet,
  cleanupSubnetLambdaEnis,
  getSubnetAttribute,
};
