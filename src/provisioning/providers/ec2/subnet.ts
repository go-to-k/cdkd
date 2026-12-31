import {
  CreateSubnetCommand,
  DeleteSubnetCommand,
  DescribeSubnetsCommand,
  ModifySubnetAttributeCommand,
  type CreateSubnetCommandOutput,
  type Subnet,
} from '@aws-sdk/client-ec2';
import { canonicalizeIpv6Cidr } from '../../../utils/ipv6-cidr.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { coerceCfnBoolean, configBooleanRefusal, configStringRefusal } from '../../config-shape.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import { replayedSendWindow } from '../ambiguous-create.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { definedAttributes } from '../../attribute-map.js';
import { inlineChildHolds, leftToInlineChild } from '../../inline-parent-holders.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  SUBNET_CREATE_ONLY_SENT,
  SUBNET_NOT_FOUND_NAMES,
  type SubnetOrphanMatch,
  createSubnetLatch,
  ec2IdsCreatedByThisProcess,
  isNamedError,
  replayedRecordNote,
  sameCreateOnlySent,
} from './common.js';
import {
  AAAA_MEMBER,
  type SubnetDetachAttribute,
  readSubnetCreateInputs,
  type SubnetCreateInputs,
  subnetPrivateDnsMemberValue,
  subnetPrivateDnsOptionsRefusal,
} from './subnet-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  continueAfterDeadline,
  finishCallerSwap,
  finishSwap,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

const SUBNET_POOL_ASSOCIATION_READS = 10;

const SUBNET_PREPARED_KEYS = [
  'MapPublicIpOnLaunch',
  'EnableDns64',
  'Ipv6CidrBlock',
  'AssignIpv6AddressOnCreation',
  'Ipv6Native',
  'PrivateDnsNameOptionsOnLaunch',
] as const;
const subnetPreparedRefusal = (
  bag: Record<string, unknown>,
  key: (typeof SUBNET_PREPARED_KEYS)[number]
): string | undefined =>
  key === 'Ipv6CidrBlock'
    ? configStringRefusal(bag, key, '<unset>', 'Subnet')
    : key === 'PrivateDnsNameOptionsOnLaunch'
      ? subnetPrivateDnsOptionsRefusal(bag[key])
      : configBooleanRefusal(bag, key, 'Subnet');

/**
 * The schema does not mark Ipv6CidrBlock create-only, but EC2 cannot swap it on an IPv6-native
 * subnet.
 */
export function swapsIpv6NativeBlock(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>
): boolean {
  const native = [desired, previous].some((bag) => coerceCfnBoolean(bag['Ipv6Native']) === true);
  const block = ({ Ipv6CidrBlock: v }: Record<string, unknown>): unknown =>
    typeof v === 'string' ? (canonicalizeIpv6Cidr(v) ?? v) : v;
  return native && block(desired) !== block(previous);
}

export function refuseSubnetProperties(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext | UpdateContext,
  physicalId?: string
): { prepared: Record<string, unknown>; dropped: (typeof SUBNET_PREPARED_KEYS)[number][] } {
  let prepared = properties;
  const dropped: (typeof SUBNET_PREPARED_KEYS)[number][] = [];
  for (const key of SUBNET_PREPARED_KEYS) {
    const message = subnetPreparedRefusal(properties, key);
    if (message === undefined) continue;
    if (context?.replayingState !== true) {
      throw new ProvisioningError(message, resourceType, logicalId, physicalId);
    }
    this.logger.warn(
      safeMsg`${logicalId}: ${message}; leaving ${key} unchanged during state replay`
    );
    prepared = { ...prepared };
    delete prepared[key];
    dropped.push(key);
  }
  return { prepared, dropped };
}

export async function prepareSubnetProperties(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext | UpdateContext,
  physicalId?: string,
  previousProperties?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { prepared, dropped } = this.refuseSubnetProperties(
    logicalId,
    resourceType,
    properties,
    context,
    physicalId
  );
  for (const key of dropped) {
    const refusal = (bag: Record<string, unknown>) => subnetPreparedRefusal(bag, key);
    if (previousProperties?.[key] !== undefined) {
      const baseline =
        refusal(previousProperties) === undefined
          ? previousProperties
          : await this.readSubnetCurrentState(physicalId!);
      if (baseline && baseline !== RESOURCE_NOT_FOUND && baseline[key] !== undefined) {
        prepared[key] = baseline[key];
      } else if (baseline === undefined || baseline === RESOURCE_NOT_FOUND) {
        throw new ProvisioningError(
          `Cannot read ${key} for Subnet ${logicalId}; retry after DescribeSubnets succeeds`,
          resourceType,
          logicalId,
          physicalId
        );
      }
    }
  }
  return prepared;
}

/** Must make no AWS call: replacement runs it before deleting the old subnet. */
export function createSubnetPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  prepared: Record<string, unknown>;
  vpcId: string;
  cidrBlock: string | undefined;
  ipv6Native: boolean | undefined;
  inputs: SubnetCreateInputs;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const { prepared } = this.refuseSubnetProperties(logicalId, resourceType, properties, context);

  const vpcId = properties['VpcId'] as string;
  const cidrBlock = properties['CidrBlock'] as string | undefined;
  const ipv6Native = coerceCfnBoolean(prepared['Ipv6Native']);
  const read = readSubnetCreateInputs(properties, resourceType);
  if ('refusal' in read) {
    throw markNonRetryable(
      new ProvisioningError(
        `${read.refusal}. The Subnet ${logicalId} was not created.${replayedRecordNote(context)}`,
        resourceType,
        logicalId
      )
    );
  }
  const inputs = read.inputs;

  if (!vpcId || (!cidrBlock && inputs.ipv4PoolId === undefined && ipv6Native !== true)) {
    throw new ProvisioningError(
      `VpcId and CidrBlock are required for Subnet ${logicalId} (CidrBlock may be omitted only when Ipv6Native is true or Ipv4IpamPoolId is set)`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, prepared, vpcId, cidrBlock, ipv6Native, inputs };
}

export async function createSubnet(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Subnet ${logicalId}`);
  const { desiredTags, prepared, vpcId, cidrBlock, ipv6Native, inputs } =
    this.createSubnetPreflight(logicalId, resourceType, properties, context);
  const orphanCidr: SubnetOrphanMatch | undefined = cidrBlock
    ? { cidr: cidrBlock, family: 'ipv4' as const }
    : inputs.ipv4PoolId !== undefined
      ? { ipamPoolId: inputs.ipv4PoolId }
      : typeof prepared['Ipv6CidrBlock'] === 'string'
        ? { cidr: prepared['Ipv6CidrBlock'], family: 'ipv6' as const }
        : inputs.ipv6PoolId !== undefined
          ? { ipamPoolId: inputs.ipv6PoolId }
          : undefined;

  let leftBehindId: string | undefined;
  try {
    const createClient = await this.getCreateClient();
    const orphanWindow = createSubnetLatch.take(logicalId);
    if (orphanWindow !== undefined && orphanCidr !== undefined) {
      await this.reportPossibleOrphanSubnets(
        logicalId,
        vpcId,
        orphanCidr,
        desiredTags,
        orphanWindow,
        context
      );
    }
    const attemptStartMs = Date.now();
    let response: CreateSubnetCommandOutput;
    let tagsApplied: boolean;
    try {
      ({ response, tagsApplied } = await this.sendTaggedCreate(
        logicalId,
        'subnet',
        desiredTags,
        (TagSpecifications) =>
          createClient.send(
            new CreateSubnetCommand({
              VpcId: vpcId,
              CidrBlock: cidrBlock || undefined,
              Ipv6CidrBlock: prepared['Ipv6CidrBlock'] as string | undefined,
              Ipv6Native: ipv6Native,
              AvailabilityZone: (properties['AvailabilityZone'] as string) ?? undefined,
              ...(inputs.availabilityZoneId !== undefined && {
                AvailabilityZoneId: inputs.availabilityZoneId,
              }),
              ...(inputs.ipv4PoolId !== undefined && { Ipv4IpamPoolId: inputs.ipv4PoolId }),
              ...(inputs.ipv4NetmaskLength !== undefined && {
                Ipv4NetmaskLength: inputs.ipv4NetmaskLength,
              }),
              ...(inputs.ipv6PoolId !== undefined && { Ipv6IpamPoolId: inputs.ipv6PoolId }),
              ...(inputs.ipv6NetmaskLength !== undefined && {
                Ipv6NetmaskLength: inputs.ipv6NetmaskLength,
              }),
              ...(TagSpecifications && { TagSpecifications }),
            })
          )
      ));
    } catch (error) {
      createSubnetLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const subnetId = response.Subnet!.SubnetId!;
    ec2IdsCreatedByThisProcess.add(subnetId);
    reportCreatedResource(logicalId, resourceType, subnetId);
    const subnetReplayWindow = replayedSendWindow(response, attemptStartMs);
    if (subnetReplayWindow !== undefined && orphanCidr !== undefined) {
      await this.reportPossibleOrphanSubnets(
        logicalId,
        vpcId,
        orphanCidr,
        desiredTags,
        subnetReplayWindow,
        context
      );
    }
    const availabilityZone = response.Subnet!.AvailabilityZone!;

    // Delete the subnet if wiring fails: state never records it, and every CreateSubnet returns a
    // new id.
    try {
      if (!tagsApplied)
        await this.applyTags(
          subnetId,
          desiredTags,
          logicalId,
          maskerOrIdentity(context?.maskSecrets)
        );

      if (prepared['Ipv6CidrBlock'] !== undefined || inputs.ipv6PoolId !== undefined) {
        const reads = waitReads(this.logger, `Subnet ${logicalId}`, 'ends-on-interrupt');
        let associationId = response.Subnet?.Ipv6CidrBlockAssociationSet?.[0]?.AssociationId;
        for (
          let attempt = 1;
          !associationId &&
          inputs.ipv6PoolId !== undefined &&
          attempt <= SUBNET_POOL_ASSOCIATION_READS;
          attempt++
        ) {
          if (attempt > 1) await this.sleep(2000);
          const live = await reads
            .next(() => this.ec2Client.send(new DescribeSubnetsCommand({ SubnetIds: [subnetId] })))
            .catch((error: unknown) => {
              if (isNamedError(error, SUBNET_NOT_FOUND_NAMES)) return undefined;
              throw error;
            });
          associationId = live?.Subnets?.[0]?.Ipv6CidrBlockAssociationSet?.[0]?.AssociationId;
        }
        if (!associationId) {
          throw new ProvisioningError(
            `CreateSubnet returned no IPv6 association ID for ${logicalId}${reads.note()}`,
            resourceType,
            logicalId,
            subnetId
          );
        }
        await this.waitForSubnetIpv6Association(
          logicalId,
          subnetId,
          resourceType,
          associationId,
          'associated'
        );
      }

      if (coerceCfnBoolean(prepared['MapPublicIpOnLaunch']) === true) {
        await this.ec2Client.send(
          new ModifySubnetAttributeCommand({
            SubnetId: subnetId,
            MapPublicIpOnLaunch: { Value: true },
          })
        );
        await this.waitForSubnetAttribute(subnetId, true);
      }
      const dns64 = coerceCfnBoolean(prepared['EnableDns64']);
      if (dns64 !== undefined) {
        await this.ec2Client.send(
          new ModifySubnetAttributeCommand({
            SubnetId: subnetId,
            EnableDns64: { Value: dns64 },
          })
        );
        await this.waitForSubnetAttribute(subnetId, dns64, 'EnableDns64');
      }
      const assignIpv6 = coerceCfnBoolean(prepared['AssignIpv6AddressOnCreation']);
      const createdAssign =
        response.Subnet?.AssignIpv6AddressOnCreation ?? (ipv6Native === true ? undefined : false);
      if (assignIpv6 !== undefined && assignIpv6 !== createdAssign) {
        await this.writeSubnetAttribute(subnetId, 'AssignIpv6AddressOnCreation', assignIpv6);
      }
      await this.applySubnetPrivateDnsOptions(
        subnetId,
        prepared['PrivateDnsNameOptionsOnLaunch'],
        undefined,
        false
      );
    } catch (innerError) {
      try {
        await continueAfterDeadline(async () => {
          await this.ec2Client.send(new DeleteSubnetCommand({ SubnetId: subnetId }));
          retractCreatedResource(logicalId, resourceType, subnetId);
          this.logger.debug(
            `Cleaned up partially-created Subnet ${logicalId} (${subnetId}) after wiring failure`
          );
        });
      } catch (cleanupError) {
        leftBehindId = subnetId;
        const cleanupHead = `Failed to clean up partially-created Subnet ${logicalId} (${subnetId}): `;
        this.logger.warn(
          `${cleanupHead}${this.warnFailureSentence(cleanupHead, cleanupError, maskerOrIdentity(context?.maskSecrets))} Manual deletion may be required before the next deploy: ${pasteableAwsCommand()`aws ec2 delete-subnet --subnet-id ${subnetId}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    this.logger.debug(`Successfully created Subnet ${logicalId}: ${subnetId}`);

    return {
      physicalId: subnetId,
      ...(prepared !== properties && { effectiveProperties: prepared }),
      attributes: definedAttributes({
        SubnetId: subnetId,
        AvailabilityZone: availabilityZone,
        AvailabilityZoneId: response.Subnet?.AvailabilityZoneId,
        CidrBlock: response.Subnet?.CidrBlock ?? (cidrBlock || undefined),
        VpcId: response.Subnet?.VpcId ?? vpcId,
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Subnet ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (leftBehindId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindId);
      // Non-retryable for a pool-allocated subnet: no CIDR collides, so a retry would make
      // another.
      if (orphanCidr !== undefined && 'ipamPoolId' in orphanCidr) markNonRetryable(thrown);
    }
    throw thrown;
  }
}

/** Ipv6Native must stay last, after the SUBNET_CREATE_ONLY_SENT keys. */
export const SUBNET_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  ...SUBNET_CREATE_ONLY_SENT.map((key): ImmutableProperty => ({
    key,
    same: (a, b) => sameCreateOnlySent(key, a, b),
  })),
  {
    key: 'Ipv6Native',
    awsDefault: false,
    same: (a, b) => coerceCfnBoolean(a) === coerceCfnBoolean(b),
  },
];

export async function updateSubnet(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  return warnImmutablesKeptOnRevert(
    SUBNET_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    context,
    { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
    () =>
      updateSubnetInPlace.call(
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

async function updateSubnetInPlace(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Subnet ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  let prepared = await this.prepareSubnetProperties(
    logicalId,
    resourceType,
    properties,
    context,
    physicalId,
    previousProperties
  );

  try {
    for (const spec of SUBNET_IMMUTABLE_PROPERTIES.slice(0, -1)) {
      const createOnly = spec.key;
      const moved = immutablePropertyChange(spec, properties, previousProperties, context);
      if (moved !== undefined) {
        throw new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          `destroy + redeploy the Subnet (and the resources that depend on it). ${createOnly} is immutable in AWS`
        );
      }
    }
    const nextNative = coerceCfnBoolean(prepared['Ipv6Native']);
    const prevNative = coerceCfnBoolean(previousProperties['Ipv6Native']);
    if (
      immutablePropertyChange(
        SUBNET_IMMUTABLE_PROPERTIES[SUBNET_IMMUTABLE_PROPERTIES.length - 1]!,
        { Ipv6Native: nextNative },
        { Ipv6Native: prevNative },
        context
      ) !== undefined
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        'destroy + redeploy the Subnet (and the resources that depend on it). Ipv6Native is immutable in AWS'
      );
    }
    if (
      prepared['Ipv6CidrBlock'] === properties['Ipv6CidrBlock'] &&
      swapsIpv6NativeBlock(prepared, previousProperties)
    ) {
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
        throw new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          'destroy + redeploy the Subnet (and the resources that depend on it). An IPv6-only (Ipv6Native) subnet cannot change its Ipv6CidrBlock in place: EC2 refuses to detach its block'
        );
      }
      this.logger.warn(
        safeMsg`${logicalId}: an IPv6-only (Ipv6Native) subnet cannot change its Ipv6CidrBlock in place; leaving the current block`
      );
      prepared = { ...prepared };
      if (previousProperties['Ipv6CidrBlock'] === undefined) delete prepared['Ipv6CidrBlock'];
      else prepared['Ipv6CidrBlock'] = previousProperties['Ipv6CidrBlock'];
    }

    // CloudFormation keeps the live MapPublicIpOnLaunch on removal, so an absent desired value
    // sends nothing.
    const newMapPublicIp = coerceCfnBoolean(prepared['MapPublicIpOnLaunch']);
    const oldMapPublicIp = coerceCfnBoolean(previousProperties['MapPublicIpOnLaunch']);
    if (
      context?.replayingState === true &&
      newMapPublicIp === undefined &&
      prepared['MapPublicIpOnLaunch'] === properties['MapPublicIpOnLaunch'] &&
      oldMapPublicIp === true
    ) {
      this.logger.warn(
        safeMsg`Subnet ${logicalId}: MapPublicIpOnLaunch may stay true after the rollback, since the restored record does not declare it (CloudFormation keeps a removed value)`
      );
    }
    if (newMapPublicIp !== undefined && newMapPublicIp !== oldMapPublicIp) {
      await this.ec2Client.send(
        new ModifySubnetAttributeCommand({
          SubnetId: physicalId,
          MapPublicIpOnLaunch: { Value: newMapPublicIp },
        })
      );
      await this.waitForSubnetAttribute(physicalId, newMapPublicIp);
    }

    const dns64 = coerceCfnBoolean(prepared['EnableDns64']);
    const keptDns64 = prepared['EnableDns64'] !== properties['EnableDns64'];
    let previousDns64 = coerceCfnBoolean(previousProperties['EnableDns64']);
    if (!keptDns64 && dns64 !== undefined && context?.unsettledProperties?.has('EnableDns64')) {
      const live = await this.readSubnetCurrentState(physicalId, new Set(['EnableDns64']));
      if (live === RESOURCE_NOT_FOUND || live === undefined) {
        throw new ProvisioningError(
          'Subnet was not returned by DescribeSubnets; retry the subnet read',
          resourceType,
          logicalId,
          physicalId
        );
      }
      previousDns64 = live['EnableDns64'] as boolean;
    }
    const changedDns64 = !keptDns64 && dns64 !== undefined && dns64 !== previousDns64;
    const applyDns64 = async (value: boolean): Promise<void> => {
      context?.markUnsettled?.('EnableDns64');
      await this.ec2Client.send(
        new ModifySubnetAttributeCommand({ SubnetId: physicalId, EnableDns64: { Value: value } })
      );
      await this.waitForSubnetAttribute(physicalId, value, 'EnableDns64');
    };
    if (changedDns64 && dns64 === false) await applyDns64(false);

    const assignIpv6 = coerceCfnBoolean(prepared['AssignIpv6AddressOnCreation']);
    const changedAssignIpv6 =
      prepared['AssignIpv6AddressOnCreation'] === properties['AssignIpv6AddressOnCreation'] &&
      assignIpv6 !== undefined &&
      (assignIpv6 !== coerceCfnBoolean(previousProperties['AssignIpv6AddressOnCreation']) ||
        context?.unsettledProperties?.has('AssignIpv6AddressOnCreation') === true);
    const applyAssignIpv6 = async (value: boolean): Promise<void> => {
      context?.markUnsettled?.('AssignIpv6AddressOnCreation');
      await this.writeSubnetAttribute(physicalId, 'AssignIpv6AddressOnCreation', value);
    };
    if (changedAssignIpv6 && assignIpv6 === false) await applyAssignIpv6(false);
    const applyPrivateDns = async (pass: 'disable' | 'rest', skipAaaaOn = false): Promise<void> => {
      if (prepared['PrivateDnsNameOptionsOnLaunch'] !== properties['PrivateDnsNameOptionsOnLaunch'])
        return;
      await this.applySubnetPrivateDnsOptions(
        physicalId,
        prepared['PrivateDnsNameOptionsOnLaunch'],
        previousProperties['PrivateDnsNameOptionsOnLaunch'],
        context?.unsettledProperties?.has('PrivateDnsNameOptionsOnLaunch') === true,
        context?.markUnsettled,
        pass,
        skipAaaaOn
      );
    };
    await applyPrivateDns('disable');

    const keptIpv6 = prepared['Ipv6CidrBlock'] !== properties['Ipv6CidrBlock'];
    const attached = prepared['Ipv6CidrBlock'] !== undefined;
    const declaredAaaa = subnetPrivateDnsMemberValue(
      prepared['PrivateDnsNameOptionsOnLaunch'],
      AAAA_MEMBER
    );
    const declaredDetachValue = (attribute: SubnetDetachAttribute): boolean | undefined =>
      attribute === 'EnableResourceNameDnsAAAARecordOnLaunch'
        ? (declaredAaaa as boolean | undefined)
        : coerceCfnBoolean(prepared[attribute]);
    const restore = new Set<SubnetDetachAttribute>();
    const restoreCleared = new Set<SubnetDetachAttribute>();
    let swapped = false;
    const blockChild = 'AWS::EC2::SubnetCidrBlock';
    const blockHolds =
      prepared['Ipv6CidrBlock'] === undefined
        ? inlineChildHolds(blockChild, logicalId, physicalId, previousProperties['Ipv6CidrBlock'])
        : [];
    if (
      !keptIpv6 &&
      (prepared['Ipv6CidrBlock'] !== previousProperties['Ipv6CidrBlock'] ||
        context?.unsettledProperties?.has('Ipv6CidrBlock')) &&
      !leftToInlineChild(blockChild, logicalId, blockHolds, this.logger)
    ) {
      const cleared = await this.updateSubnetIpv6CidrBlock(
        logicalId,
        physicalId,
        resourceType,
        prepared['Ipv6CidrBlock'] as string | undefined,
        true,
        context?.markUnsettled,
        undefined,
        (live) => leftToInlineChild(blockChild, logicalId, blockHolds, this.logger, [live])
      );
      swapped = true;
      for (const attribute of cleared) {
        if (attached && declaredDetachValue(attribute) !== false) {
          restore.add(attribute);
          restoreCleared.add(attribute);
        }
      }
    }
    for (const attribute of ['EnableDns64', 'AssignIpv6AddressOnCreation'] as const) {
      if (
        declaredDetachValue(attribute) === undefined &&
        attached &&
        context?.unsettledProperties?.has(attribute) === true &&
        coerceCfnBoolean(previousProperties[attribute]) !== false
      ) {
        restore.add(attribute);
      }
    }
    const declaredAssign = declaredDetachValue('AssignIpv6AddressOnCreation');
    let blockless = false;
    let liveSubnet: Subnet | undefined;
    if (
      prepared['Ipv6CidrBlock'] === undefined &&
      coerceCfnBoolean(prepared['Ipv6Native']) !== true &&
      (declaredAssign === true || declaredAaaa === true || dns64 === true)
    ) {
      const live = await this.ec2Client.send(
        new DescribeSubnetsCommand({ SubnetIds: [physicalId] })
      );
      liveSubnet = live.Subnets?.[0];
      blockless = !(liveSubnet?.Ipv6CidrBlockAssociationSet ?? []).some(
        (association) => association.Ipv6CidrBlockState?.State === 'associated'
      );
    }
    // Resend a declared true the live subnet holds off: a record can keep true over a skipped
    // write.
    const keptAssign =
      prepared['AssignIpv6AddressOnCreation'] !== properties['AssignIpv6AddressOnCreation'];
    const keptDns =
      prepared['PrivateDnsNameOptionsOnLaunch'] !== properties['PrivateDnsNameOptionsOnLaunch'];
    const liveOffAssign =
      !keptAssign && declaredAssign === true && liveSubnet?.AssignIpv6AddressOnCreation === false;
    const liveOffDns64 = !keptDns64 && dns64 === true && liveSubnet?.EnableDns64 === false;
    const liveOffAaaa =
      !keptDns &&
      declaredAaaa === true &&
      liveSubnet?.PrivateDnsNameOptionsOnLaunch?.EnableResourceNameDnsAAAARecord === false;
    const recordAssignOn =
      restore.has('AssignIpv6AddressOnCreation') || (changedAssignIpv6 && assignIpv6 === true);
    const wantsAssignOn = recordAssignOn || liveOffAssign;
    const wantsAaaaOn =
      restore.has('EnableResourceNameDnsAAAARecordOnLaunch') ||
      (declaredAaaa === true &&
        (subnetPrivateDnsMemberValue(
          previousProperties['PrivateDnsNameOptionsOnLaunch'],
          AAAA_MEMBER
        ) !== true ||
          context?.unsettledProperties?.has('PrivateDnsNameOptionsOnLaunch') === true));
    // A true write with no IPv6 block is skipped and recorded false so the next diff retries it;
    // add no canonicalizer.
    let recorded = prepared;
    const skipOn = (key: string, value: unknown, member: string): void => {
      this.logger.warn(
        safeMsg`Subnet ${logicalId}: ${member} is true but the subnet has no IPv6 block, so EC2 cannot keep it on; it stays off until a deploy finds a block`
      );
      recorded = { ...recorded, [key]: value };
    };
    if (blockless && declaredAssign === true) {
      skipOn('AssignIpv6AddressOnCreation', false, 'AssignIpv6AddressOnCreation');
    }
    if (blockless && declaredAaaa === true) {
      skipOn(
        'PrivateDnsNameOptionsOnLaunch',
        {
          ...(recorded['PrivateDnsNameOptionsOnLaunch'] as Record<string, unknown>),
          [AAAA_MEMBER.member]: false,
        },
        'PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsAAAARecord'
      );
    }
    const recordDns64On = restore.has('EnableDns64') || (changedDns64 && dns64 === true);
    const wantsDns64On = recordDns64On || liveOffDns64;
    if (blockless && dns64 === true) skipOn('EnableDns64', false, 'EnableDns64');
    const resendAaaa = liveOffAaaa && !wantsAaaaOn && !blockless;
    for (const [member, liveOnly] of [
      ['EnableDns64', liveOffDns64 && !recordDns64On],
      ['AssignIpv6AddressOnCreation', liveOffAssign && !recordAssignOn],
      ['PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsAAAARecord', resendAaaa],
    ] as const) {
      if (liveOnly && !blockless) {
        this.logger.debug(
          safeMsg`Subnet ${logicalId}: ${member} is declared true but the live subnet holds it off; sending it again`
        );
      }
    }
    const writeAaaaOn = async (): Promise<void> => {
      context?.markUnsettled?.('PrivateDnsNameOptionsOnLaunch');
      await this.writeSubnetAttribute(physicalId, 'EnableResourceNameDnsAAAARecordOnLaunch', true);
    };
    const turnOn: Array<[SubnetDetachAttribute, boolean, () => Promise<void>]> = [
      ['EnableDns64', wantsDns64On && !blockless, () => applyDns64(true)],
      ['AssignIpv6AddressOnCreation', wantsAssignOn && !blockless, () => applyAssignIpv6(true)],
      [
        'EnableResourceNameDnsAAAARecordOnLaunch',
        restore.has('EnableResourceNameDnsAAAARecordOnLaunch') || resendAaaa,
        writeAaaaOn,
      ],
    ];
    // Restore cleared attributes before any other write, past the deadline and Ctrl-C, so a
    // refusal cannot strand them off.
    const what = `Subnet ${logicalId} IPv6 block change`;
    if (restoreCleared.size > 0) {
      await finishCallerSwap(what, async () => {
        let firstError: unknown;
        for (const [attribute, wanted, write] of turnOn) {
          if (!wanted || !restoreCleared.has(attribute)) continue;
          try {
            await write();
          } catch (error) {
            firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
      });
    } else if (swapped) finishSwap(what);
    for (const [attribute, wanted, write] of turnOn) {
      if (!wanted || restoreCleared.has(attribute)) continue;
      throwIfDeadlineExpired();
      await write();
    }
    await applyPrivateDns('rest', blockless);

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskerOrIdentity(context?.maskSecrets)
    );

    this.logger.debug(`Successfully updated Subnet ${logicalId}`);

    // No attributes: a partial set would replace the stored ones.
    return {
      physicalId,
      wasReplaced: false,
      ...(recorded !== properties && { effectiveProperties: recorded }),
    };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Subnet ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export const subnetMethods = {
  refuseSubnetProperties,
  prepareSubnetProperties,
  createSubnetPreflight,
  createSubnet,
  updateSubnet,
};
