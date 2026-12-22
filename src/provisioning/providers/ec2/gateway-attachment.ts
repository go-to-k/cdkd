import {
  DescribeInternetGatewaysCommand,
  AttachInternetGatewayCommand,
  DetachInternetGatewayCommand,
  AttachVpnGatewayCommand,
  DetachVpnGatewayCommand,
  DescribeVpnGatewaysCommand,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage, packCompositeId } from '../../composite-id.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { runSwap, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { survivingHolderOfPhysicalId } from '../../surviving-holders.js';
import { isEc2NotFoundCode, isNamedError } from './common.js';
import {
  EC2_VPC_GATEWAY_ATTACHMENT_ID_FORMAT,
  VPN_DETACH_IN_PROGRESS_ERRORS,
  VPN_GATEWAY_ATTACHMENT_WAIT_MS,
  vpcGatewayAttachmentAttributes,
} from './network-support.js';
import type { EC2Provider } from '../ec2-provider.js';

export function resolveVpcGatewayAttachmentTarget(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { vpcId: string; kind: 'igw' | 'vgw'; gatewayId: string } {
  const vpcId = properties['VpcId'];
  const igw = properties['InternetGatewayId'];
  const vgw = properties['VpnGatewayId'];
  const hasIgw = typeof igw === 'string' && igw !== '';
  const hasVgw = typeof vgw === 'string' && vgw !== '';
  if (typeof vpcId !== 'string' || vpcId === '' || hasIgw === hasVgw) {
    throw new ProvisioningError(
      hasIgw && hasVgw
        ? `VPCGatewayAttachment ${logicalId} specifies both InternetGatewayId and VpnGatewayId; CloudFormation accepts exactly one`
        : `VpcId and exactly one of InternetGatewayId / VpnGatewayId are required for VPCGatewayAttachment ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return hasIgw
    ? { vpcId, kind: 'igw', gatewayId: igw }
    : { vpcId, kind: 'vgw', gatewayId: vgw as string };
}

/** Must make no AWS call: a replacement runs it before deleting the old attachment. */
export function createVpcGatewayAttachmentPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { vpcId: string; kind: 'igw' | 'vgw'; gatewayId: string; physicalId: string } {
  const { vpcId, kind, gatewayId } = this.resolveVpcGatewayAttachmentTarget(
    logicalId,
    resourceType,
    properties
  );

  // Pack before the AWS call, so a refusal cannot leave an attachment without a state record.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: kind === 'igw' ? 'internetGatewayId' : 'vpnGatewayId', value: gatewayId },
      { name: 'vpcId', value: vpcId },
    ],
    {
      // The refusal quotes the segment value, so always pass the masker.
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );
  return { vpcId, kind, gatewayId, physicalId };
}

export async function createVpcGatewayAttachment(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating VPCGatewayAttachment ${logicalId}`);

  const { vpcId, kind, gatewayId, physicalId } = this.createVpcGatewayAttachmentPreflight(
    logicalId,
    resourceType,
    properties,
    context
  );

  let attachSent = false;
  try {
    if (kind === 'igw') {
      await this.ec2Client.send(
        new AttachInternetGatewayCommand({ VpcId: vpcId, InternetGatewayId: gatewayId })
      );
    } else {
      // A `Route` through the gateway is accepted only once the attachment is `attached`.
      await this.ec2Client.send(
        new AttachVpnGatewayCommand({ VpcId: vpcId, VpnGatewayId: gatewayId })
      );
      attachSent = true;
      reportCreatedResource(logicalId, resourceType, physicalId);
      await this.waitForVpnGatewayAttachment(gatewayId, vpcId, 'attached', logicalId);
    }

    this.logger.debug(`Successfully created VPCGatewayAttachment ${logicalId}: ${physicalId}`);

    return {
      physicalId,
      attributes: vpcGatewayAttachmentAttributes(kind),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create VPCGatewayAttachment ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (attachSent) markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
    throw thrown;
  }
}

export async function waitForVpnGatewayAttachment(
  this: EC2Provider,
  vpnGatewayId: string,
  vpcId: string,
  target: 'attached' | 'detached',
  logicalId: string,
  redetach?: () => Promise<unknown>
): Promise<void> {
  const started = Date.now();
  const waitMs = sdkWaitCapMs('AWS::EC2::VPCGatewayAttachment', VPN_GATEWAY_ATTACHMENT_WAIT_MS);
  let redetachSent = false;
  let delay = 2000;
  let last = 'unknown';
  // go-to-k/cdkd#8837: a gateway swap's recovery chains these waits past the
  // deadline, so Ctrl-C stops each one.
  const watch = startInterruptWatch(`VPCGatewayAttachment ${logicalId} gateway ${target} wait`);
  try {
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // Check every entry for this VPC: an old `detached` one can sit beside the current one.
      let states: string[];
      try {
        const resp = await this.ec2Client.send(
          new DescribeVpnGatewaysCommand({ VpnGatewayIds: [vpnGatewayId] })
        );
        states = (resp.VpnGateways?.[0]?.VpcAttachments ?? [])
          .filter((a) => a.VpcId === vpcId)
          .map((a) => String(a.State));
      } catch (error) {
        if (target === 'detached' && isEc2NotFoundCode(error)) return;
        throw error;
      }
      if (target === 'attached' && states.includes('attached')) return;
      if (target === 'detached' && states.every((st) => st === 'detached')) return;
      // A detach refused as `IncorrectState` while `attaching` never took, so resend it once the
      // state is `attached`.
      if (target === 'detached' && redetach && !redetachSent && states.includes('attached')) {
        redetachSent = true;
        throwIfDeadlineExpired(); // go-to-k/cdkd#8837: the read may have crossed it
        try {
          await redetach();
        } catch (error) {
          if (!isNamedError(error, VPN_DETACH_IN_PROGRESS_ERRORS) && !isEc2NotFoundCode(error)) {
            throw error;
          }
        }
      }
      last = states.length === 0 ? 'absent' : states.join(', ');
      if (Date.now() - started >= waitMs) {
        throw new Error(
          `VPN gateway ${vpnGatewayId} attachment to ${vpcId} did not reach '${target}' within ` +
            `${waitMs / 60000} minutes (last state: ${last}) for ${logicalId}`
        );
      }
      await this.sleep(delay);
      delay = Math.min(delay * 2, 10000);
    }
  } finally {
    watch.dispose();
  }
}

/**
 * Cloud Control records hold a type token (`IGW`/`VGW`/`InternetGateway`/`VPN`) in place of the
 * gateway id; never send it to AWS.
 */
export function parseVpcGatewayAttachmentId(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string
): { kind: 'igw' | 'vgw'; gatewayId: string | undefined; vpcId: string } {
  const parts = physicalId.split('|');
  const [first, vpcId] = parts;
  if (parts.length === 2 && first && vpcId) {
    if (first.startsWith('igw-')) return { kind: 'igw', gatewayId: first, vpcId };
    if (first.startsWith('vgw-')) return { kind: 'vgw', gatewayId: first, vpcId };
    if (first === 'IGW' || first === 'InternetGateway') {
      return { kind: 'igw', gatewayId: undefined, vpcId };
    }
    if (first === 'VGW' || first === 'VPN') return { kind: 'vgw', gatewayId: undefined, vpcId };
  }
  throw new ProvisioningError(
    compositeIdFormatMessage(EC2_VPC_GATEWAY_ATTACHMENT_ID_FORMAT, logicalId, physicalId),
    resourceType,
    logicalId,
    physicalId
  );
}

export async function findAttachedGatewayId(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  vpcId: string,
  includeDetaching: boolean
): Promise<string | undefined> {
  const filter = { Filters: [{ Name: 'attachment.vpc-id', Values: [vpcId] }] };
  if (kind === 'igw') {
    const resp = await this.ec2Client.send(new DescribeInternetGatewaysCommand(filter));
    return resp.InternetGateways?.find((g) =>
      g.Attachments?.some(
        (a) => a.VpcId === vpcId && ['available', 'attached'].includes(String(a.State))
      )
    )?.InternetGatewayId;
  }
  const live = includeDetaching
    ? ['attaching', 'attached', 'detaching']
    : ['attaching', 'attached'];
  const resp = await this.ec2Client.send(new DescribeVpnGatewaysCommand(filter));
  return resp.VpnGateways?.find(
    (g) =>
      g.State !== 'deleted' &&
      g.VpcAttachments?.some((a) => a.VpcId === vpcId && live.includes(String(a.State)))
  )?.VpnGatewayId;
}

export function recordedGatewayIdOf(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  properties: Record<string, unknown> | undefined
): string | undefined {
  const value = properties?.[kind === 'igw' ? 'InternetGatewayId' : 'VpnGatewayId'];
  return typeof value === 'string' && value.startsWith(`${kind}-`) ? value : undefined;
}

/**
 * Pin to the recorded id: a shared VPC can hold another stack's gateway. One found only by VPC
 * filter is refused.
 */
export async function resolveTokenRecordGateway(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  vpcId: string,
  recordedProperties: Record<string, unknown> | undefined,
  logicalId: string,
  resourceType: string,
  physicalId: string
): Promise<string | undefined> {
  const recorded = this.recordedGatewayIdOf(kind, recordedProperties);
  if (recorded !== undefined) return recorded;
  const found = await this.findAttachedGatewayId(kind, vpcId, true);
  if (found === undefined) return undefined;
  throw new ProvisioningError(
    `VPCGatewayAttachment ${logicalId}: the record names only the attachment type and no ` +
      `${kind === 'igw' ? 'InternetGatewayId' : 'VpnGatewayId'}, and ${found} is attached to ` +
      `${vpcId}. cdkd cannot tell whether it is this stack's gateway, so it does not detach it. ` +
      `Detach it yourself if it is, or correct the record (cdkd state show).`,
    resourceType,
    logicalId,
    physicalId
  );
}

export async function isGatewayAttached(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  gatewayId: string,
  vpcId: string
): Promise<boolean> {
  if (kind === 'igw') {
    const resp = await this.ec2Client.send(
      new DescribeInternetGatewaysCommand({ InternetGatewayIds: [gatewayId] })
    );
    return (
      resp.InternetGateways?.[0]?.Attachments?.some(
        (a) => a.VpcId === vpcId && ['available', 'attached'].includes(String(a.State))
      ) ?? false
    );
  }
  const resp = await this.ec2Client.send(
    new DescribeVpnGatewaysCommand({ VpnGatewayIds: [gatewayId] })
  );
  return (
    resp.VpnGateways?.[0]?.VpcAttachments?.some(
      (a) => a.VpcId === vpcId && (a.State === 'attached' || a.State === 'attaching')
    ) ?? false
  );
}

export async function attachVpcGateway(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  gatewayId: string,
  vpcId: string,
  logicalId: string,
  onAttachSent?: () => void
): Promise<void> {
  if (!(await this.isGatewayAttached(kind, gatewayId, vpcId))) {
    // go-to-k/cdkd#8837: the read may have crossed the deadline.
    throwIfDeadlineExpired();
    if (kind === 'igw') {
      await this.ec2Client.send(
        new AttachInternetGatewayCommand({ VpcId: vpcId, InternetGatewayId: gatewayId })
      );
      onAttachSent?.();
      return;
    }
    await this.ec2Client.send(
      new AttachVpnGatewayCommand({ VpcId: vpcId, VpnGatewayId: gatewayId })
    );
    onAttachSent?.();
  }
  if (kind === 'vgw') {
    await this.waitForVpnGatewayAttachment(gatewayId, vpcId, 'attached', logicalId);
  }
}

export async function detachVpcGateway(
  this: EC2Provider,
  kind: 'igw' | 'vgw',
  gatewayId: string,
  vpcId: string,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  expectedRegion: string | undefined,
  /** Called once the gateway is detaching: the detach went out, or was already under way. */
  onDetachSent?: () => void
): Promise<void> {
  const isVpnGateway = kind === 'vgw';
  let detachRefusedAsIncorrectState = false;
  try {
    await this.withDependencyViolationRetry(
      () =>
        isVpnGateway
          ? this.ec2Client.send(
              new DetachVpnGatewayCommand({ VpnGatewayId: gatewayId, VpcId: vpcId })
            )
          : this.ec2Client.send(
              new DetachInternetGatewayCommand({ InternetGatewayId: gatewayId, VpcId: vpcId })
            ),
      {
        description: `${isVpnGateway ? 'DetachVpnGateway' : 'DetachInternetGateway'} ${logicalId} (${gatewayId} from ${vpcId})`,
      }
    );
    onDetachSent?.();
  } catch (error) {
    // Match only these errors: a looser match waits out the full cap on a still-attached gateway
    // and hides the real refusal.
    if (isVpnGateway && isNamedError(error, VPN_DETACH_IN_PROGRESS_ERRORS)) {
      // Nothing this call sent was taken: the detach counts as sent only once
      // the re-sent one below is (go-to-k/cdkd#8837).
      detachRefusedAsIncorrectState = true;
      this.logger.debug(
        safeMsg`DetachVpnGateway ${logicalId}: attachment not detachable now, waiting`
      );
    } else {
      const notFound = isVpnGateway ? isEc2NotFoundCode(error) : this.isNotFoundError(error);
      if (!notFound) throw error;
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`VPCGatewayAttachment ${physicalId} does not exist, skipping detach`);
      // A not-found VPN detach can also be an attachment left `detaching`, so still wait.
      if (!isVpnGateway) return;
    }
  }

  if (isVpnGateway) {
    // Re-detach only after a refused first call: after an accepted one, a lagging `attached` read
    // draws `IncorrectState`.
    await this.waitForVpnGatewayAttachment(
      gatewayId,
      vpcId,
      'detached',
      logicalId,
      detachRefusedAsIncorrectState
        ? async () => {
            await this.ec2Client.send(
              new DetachVpnGatewayCommand({ VpnGatewayId: gatewayId, VpcId: vpcId })
            );
            onDetachSent?.();
          }
        : undefined
    );
    // The gateway came off after an `IncorrectState` (the re-sent detach
    // itself refused as in progress): the VPC lost it, so it counts as sent.
    if (detachRefusedAsIncorrectState) onDetachSent?.();
  }
}

/**
 * Never throws: the swap's own error is the one the caller reports. The caller
 * runs it past the per-resource `--resource-timeout` (go-to-k/cdkd#8837): it
 * undoes this swap's changes.
 */
export async function recoverFailedGatewaySwap(
  this: EC2Provider,
  swap: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    vpcId: string;
    desired: { kind: 'igw' | 'vgw'; gatewayId: string };
    old: { kind: 'igw' | 'vgw'; id: string } | undefined;
    newAttachSent: boolean;
    expectedRegion: string | undefined;
  }
): Promise<void> {
  const { logicalId, vpcId, desired, old } = swap;
  const attempt = async (what: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      this.logger.debug(
        safeMsg`VPCGatewayAttachment ${logicalId}: ${what} failed: ${describeAwsFailure(error).detail}`
      );
    }
  };
  if (swap.newAttachSent) {
    await attempt(`detaching the new gateway ${desired.gatewayId}`, () =>
      this.detachVpcGateway(
        desired.kind,
        desired.gatewayId,
        vpcId,
        logicalId,
        swap.resourceType,
        swap.physicalId,
        swap.expectedRegion
      )
    );
  }
  if (old !== undefined) {
    await attempt(`re-attaching the previous gateway ${old.id}`, () =>
      this.attachVpcGateway(old.kind, old.id, vpcId, logicalId)
    );
  }
  const attached: string[] = [];
  for (const g of [
    ...(old ? [{ kind: old.kind, id: old.id }] : []),
    { kind: desired.kind, id: desired.gatewayId },
  ]) {
    try {
      if (await this.isGatewayAttached(g.kind, g.id, vpcId)) attached.push(g.id);
    } catch {
      attached.push(`${g.id} (unreadable)`);
    }
  }
  if (old !== undefined && attached.length === 1 && attached[0] === old.id) {
    this.logger.warn(
      safeMsg`VPCGatewayAttachment ${logicalId}: the gateway swap failed; the previous gateway ${old.id} is attached again, as the record says`
    );
    return;
  }
  const list = attached.length === 0 ? 'none' : attached.join(', ');
  const previous = old?.id ?? 'none';
  this.logger.warn(
    safeMsg`VPCGatewayAttachment ${logicalId}: the gateway swap failed and VPC ${vpcId} now has attached: ${list}. The record still names the previous gateway (${previous}), the template the new one (${desired.gatewayId}). Redeploy before any destroy: a destroy detaches only ${previous}, and ${desired.gatewayId} left attached blocks DeleteVpc.`
  );
}

/**
 * AWS allows one IGW and one VGW per VPC, so a same-kind swap detaches first and a create-first
 * replacement cannot work.
 */
export async function updateVpcGatewayAttachment(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const desired = this.resolveVpcGatewayAttachmentTarget(logicalId, resourceType, properties);
  const recorded = this.parseVpcGatewayAttachmentId(logicalId, physicalId, resourceType);
  if (desired.vpcId !== recorded.vpcId) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      'VpcId is create-only: destroy + redeploy the VPCGatewayAttachment.'
    );
  }
  const newPhysicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      {
        name: desired.kind === 'igw' ? 'internetGatewayId' : 'vpnGatewayId',
        value: desired.gatewayId,
      },
      { name: 'vpcId', value: desired.vpcId },
    ],
    { maskSecrets: context?.maskSecrets }
  );
  const vpcId = desired.vpcId;

  try {
    const oldGatewayId =
      recorded.gatewayId ??
      (await this.resolveTokenRecordGateway(
        recorded.kind,
        vpcId,
        previousProperties,
        logicalId,
        resourceType,
        physicalId
      ));
    if (recorded.kind === desired.kind && oldGatewayId === desired.gatewayId) {
      // Attach even if the record matches: a rollback of a failed swap lands here and AWS may hold
      // no gateway.
      await this.attachVpcGateway(desired.kind, desired.gatewayId, vpcId, logicalId);
      return {
        physicalId: newPhysicalId,
        wasReplaced: false,
        attributes: vpcGatewayAttachmentAttributes(desired.kind),
      };
    }
    const detachOld = async (accepted?: () => void): Promise<void> => {
      if (oldGatewayId === undefined) return;
      // AWS refuses to detach a gateway that is not attached; a VPN gateway still `detaching` is
      // waited out.
      if (!(await this.isGatewayAttached(recorded.kind, oldGatewayId, vpcId))) {
        if (recorded.kind === 'vgw') {
          await this.waitForVpnGatewayAttachment(oldGatewayId, vpcId, 'detached', logicalId);
        }
        return;
      }
      // The detach's retry checks the deadline before it sends (go-to-k/cdkd#8837).
      await this.detachVpcGateway(
        recorded.kind,
        oldGatewayId,
        vpcId,
        logicalId,
        resourceType,
        physicalId,
        context?.expectedRegion,
        accepted
      );
    };
    let newAttachSent = false;
    const attachNew = (accepted?: () => void): Promise<void> =>
      this.attachVpcGateway(desired.kind, desired.gatewayId, vpcId, logicalId, () => {
        newAttachSent = true;
        accepted?.();
      });

    // go-to-k/cdkd#8837: the VPC holds both gateways, or neither, between
    // the two steps; once the first went out, the second (or, on a failure
    // or Ctrl-C, the recovery putting the old gateway back) runs to its end.
    // A whole swap is reported done even past the deadline or a Ctrl-C: only
    // the result records the new gateway, which a destroy must detach.
    const sameKind = recorded.kind === desired.kind;
    await runSwap({
      what: `VPCGatewayAttachment ${logicalId} gateway swap`,
      first: (accepted) => (sameKind ? detachOld(accepted) : attachNew(accepted)),
      // A first half that changed nothing (the old gateway already off)
      // leaves the second as ordinary work; its accepted write still has a
      // failure after it recovered (detach the new one, put the old back).
      second: (_first, accepted) => (sameKind ? attachNew(accepted) : detachOld(accepted)),
      callerFinishes: true,
      recover: () =>
        this.recoverFailedGatewaySwap({
          logicalId,
          resourceType,
          physicalId: newPhysicalId,
          vpcId,
          desired,
          old: oldGatewayId === undefined ? undefined : { kind: recorded.kind, id: oldGatewayId },
          newAttachSent,
          expectedRegion: context?.expectedRegion,
        }),
    });
    this.logger.debug(
      safeMsg`Swapped VPCGatewayAttachment ${logicalId} in place: ${physicalId} -> ${newPhysicalId}`
    );
    return {
      physicalId: newPhysicalId,
      wasReplaced: false,
      attributes: vpcGatewayAttachmentAttributes(desired.kind),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update VPCGatewayAttachment ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteVpcGatewayAttachment(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting VPCGatewayAttachment ${logicalId}: ${physicalId}`);

  const {
    kind,
    gatewayId: recordedGatewayId,
    vpcId,
  } = this.parseVpcGatewayAttachmentId(logicalId, physicalId, resourceType);

  // `AttachVpnGateway` succeeds if already attached, so two records can share one attachment;
  // detaching would break the other.
  const holder =
    recordedGatewayId === undefined
      ? undefined
      : survivingHolderOfPhysicalId(resourceType, logicalId, physicalId);
  if (holder !== undefined) {
    this.logger.info(
      safeMsg`VPCGatewayAttachment ${logicalId}: ${holder[0]} of this stack names the same attachment, so it was left in place`
    );
    return;
  }

  try {
    const gatewayId =
      recordedGatewayId ??
      (await this.resolveTokenRecordGateway(
        kind,
        vpcId,
        properties,
        logicalId,
        resourceType,
        physicalId
      ));
    if (gatewayId === undefined) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(
        safeMsg`VPCGatewayAttachment ${physicalId}: no gateway attached, skipping detach`
      );
      return;
    }
    await this.detachVpcGateway(
      kind,
      gatewayId,
      vpcId,
      logicalId,
      resourceType,
      physicalId,
      context?.expectedRegion
    );
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete VPCGatewayAttachment ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
  this.logger.debug(`Successfully deleted VPCGatewayAttachment ${logicalId}`);
}

export const gatewayAttachmentMethods = {
  createVpcGatewayAttachmentPreflight,
  resolveVpcGatewayAttachmentTarget,
  createVpcGatewayAttachment,
  waitForVpnGatewayAttachment,
  parseVpcGatewayAttachmentId,
  findAttachedGatewayId,
  recordedGatewayIdOf,
  resolveTokenRecordGateway,
  isGatewayAttached,
  attachVpcGateway,
  detachVpcGateway,
  recoverFailedGatewaySwap,
  updateVpcGatewayAttachment,
  deleteVpcGatewayAttachment,
};
