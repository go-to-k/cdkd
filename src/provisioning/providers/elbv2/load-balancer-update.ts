import type { ELBv2Provider } from '../elbv2-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  ModifyLoadBalancerAttributesCommand,
  SetSubnetsCommand,
  SetSecurityGroupsCommand,
  SetIpAddressTypeCommand,
  ModifyCapacityReservationCommand,
  ModifyIpPoolsCommand,
  type SubnetMapping,
  type IpAddressType,
  type EnablePrefixForIpv6SourceNatEnum,
  type EnforceSecurityGroupInboundRulesOnPrivateLinkTrafficEnum,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { ResourceUpdateNotSupportedError } from '../../../utils/error-handler.js';
import { isTruthyCfnBoolean } from '../../data-delete-intent.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { ResourceUpdateResult, SecretMasker } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  loadBalancerNameFromArn,
  recordedNameMask,
  RETAIN_REMOVED_ATTRIBUTE,
  LOG_DELIVERY_ATTRIBUTE,
} from './shared.js';
import { keptFields } from '../../kept-list-members.js';

export async function updateLoadBalancer(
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
    loadBalancerNameFromArn(physicalId)
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const handledKeys = new Set([
    'LoadBalancerAttributes',
    'Subnets',
    'SubnetMappings',
    'SecurityGroups',
    'IpAddressType',
    'Tags',
    'EnablePrefixForIpv6SourceNat',
    'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
    'Ipv4IpamPoolId',
    'MinimumLoadBalancerCapacity',
    'EnableCapacityReservationProvisionStabilize',
  ]);
  // Compare key by key: a secret is recorded as its `{{resolve:...}}` reference but arrives
  // resolved.
  let immutableChanged = false;
  for (const key of new Set([...Object.keys(properties), ...Object.keys(previousProperties)])) {
    if (handledKeys.has(key)) continue;
    if (JSON.stringify(properties[key]) === JSON.stringify(previousProperties[key])) continue;
    if (
      await unchangedBehindSecretReference({
        resourceType,
        key,
        desired: properties[key],
        previous: previousProperties[key],
        physicalName: key === 'Name' ? loadBalancerNameFromArn(physicalId) : undefined,
        maskSecrets: callerMaskSecrets,
      })
    ) {
      continue;
    }
    immutableChanged = true;
    break;
  }
  if (immutableChanged) {
    const deletionProtected = this.normalizeAttributes(
      previousProperties['LoadBalancerAttributes']
    ).some((a) => a.Key === 'deletion_protection.enabled' && isTruthyCfnBoolean(a.Value));
    const remedy = deletionProtected
      ? protectedReplacementAdvice({
          evidence:
            "cdkd's recorded properties for this load balancer carry " +
            'LoadBalancerAttributes deletion_protection.enabled=true',
          replaceFlags: deployReplaceCommand(),
          disable: {
            before: 'aws elbv2 modify-load-balancer-attributes --load-balancer-arn',
            identifier: physicalId,
            after: '--attributes Key=deletion_protection.enabled,Value=false',
            maskSecrets,
          },
        })
      : `For Name / Type / Scheme re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`;
    throw new ResourceUpdateNotSupportedError(
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      logicalId,
      'ELBv2 LoadBalancer Name / Type / Scheme are immutable on AWS — none of the ELBv2 Modify* / Set* APIs accept these fields; they are fixed at creation. cdkd handles LoadBalancerAttributes / Subnets / SubnetMappings / SecurityGroups / IpAddressType / Tags in-place. ' +
        remedy
    );
  }

  const removedLogKeys: string[] = [];
  const submittedAttrs = this.diffAttributeBag(
    'LoadBalancerAttributes',
    logicalId,
    properties['LoadBalancerAttributes'],
    previousProperties['LoadBalancerAttributes'],
    (key) => {
      if (LOG_DELIVERY_ATTRIBUTE.test(key)) removedLogKeys.push(key);
      return RETAIN_REMOVED_ATTRIBUTE();
    },
    fromReadback,
    maskSecrets
  );
  if (submittedAttrs.length > 0) {
    await this.getClient().send(
      new ModifyLoadBalancerAttributesCommand({
        LoadBalancerArn: physicalId,
        Attributes: submittedAttrs,
      })
    );
    this.logger.debug(
      `Applied ${submittedAttrs.length} LoadBalancerAttributes change(s) for ${logicalId}`
    );
  }
  const desiredAttrs = new Map(
    this.normalizeAttributes(properties['LoadBalancerAttributes']).map((a) => [a.Key, a.Value])
  );
  const exposedLogKeys = removedLogKeys.filter(
    (key) => desiredAttrs.get(`${key.split('.')[0]}.s3.enabled`) !== 'false'
  );
  if (exposedLogKeys.length > 0) {
    const mask = maskerOrIdentity(maskSecrets);
    const keys = exposedLogKeys.map((key) => mask(key)).join(', ');
    const one = exposedLogKeys.length === 1;
    this.logger.warn(
      safeMsg`${logicalId}: LoadBalancerAttributes ${one ? 'key' : 'keys'} ${keys} ${one ? 'is' : 'are'} no longer declared and ${one ? 'keeps its live value' : 'keep their live values'}, as CloudFormation leaves ${one ? 'it' : 'them'}, so the load balancer may keep delivering logs to the bucket it names. To stop it, declare the matching '<kind>_logs.s3.enabled' key as 'false' and deploy.`
    );
  }

  const newSubnets = properties['Subnets'] as string[] | undefined;
  const oldSubnets = previousProperties['Subnets'] as string[] | undefined;
  const newMappings = properties['SubnetMappings'] as SubnetMapping[] | undefined;
  const oldMappings = previousProperties['SubnetMappings'] as SubnetMapping[] | undefined;
  const newIpv6SourceNat = properties['EnablePrefixForIpv6SourceNat'] as
    | EnablePrefixForIpv6SourceNatEnum
    | undefined;
  const oldIpv6SourceNat = previousProperties['EnablePrefixForIpv6SourceNat'] as
    | EnablePrefixForIpv6SourceNatEnum
    | undefined;
  const subnetsChanged = JSON.stringify(newSubnets) !== JSON.stringify(oldSubnets);
  const mappingsChanged = JSON.stringify(newMappings) !== JSON.stringify(oldMappings);
  const ipv6SourceNatChanged =
    newIpv6SourceNat !== undefined && newIpv6SourceNat !== oldIpv6SourceNat;
  // A drift readback holds live SubnetMappings beside Subnets: send mappings only if changed or
  // Subnets did not.
  const sendMappings =
    newMappings !== undefined && newMappings.length > 0 && (mappingsChanged || !subnetsChanged);
  if (subnetsChanged || mappingsChanged || ipv6SourceNatChanged) {
    await this.getClient().send(
      new SetSubnetsCommand({
        LoadBalancerArn: physicalId,
        ...(sendMappings ? { SubnetMappings: newMappings } : { Subnets: newSubnets }),
        ...(newIpv6SourceNat !== undefined && {
          EnablePrefixForIpv6SourceNat: newIpv6SourceNat,
        }),
      })
    );
    this.logger.debug(`Updated Subnets / SubnetMappings for ${logicalId}`);
  }

  const newSGs = properties['SecurityGroups'] as string[] | undefined;
  const oldSGs = previousProperties['SecurityGroups'] as string[] | undefined;
  const newEnforce = properties['EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic'] as
    | EnforceSecurityGroupInboundRulesOnPrivateLinkTrafficEnum
    | undefined;
  const oldEnforce = previousProperties['EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic'] as
    | EnforceSecurityGroupInboundRulesOnPrivateLinkTrafficEnum
    | undefined;
  const enforceChanged = newEnforce !== undefined && newEnforce !== oldEnforce;
  if (JSON.stringify(newSGs) !== JSON.stringify(oldSGs) || enforceChanged) {
    await this.getClient().send(
      new SetSecurityGroupsCommand({
        LoadBalancerArn: physicalId,
        SecurityGroups: newSGs ?? [],
        ...(newEnforce !== undefined && {
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: newEnforce,
        }),
      })
    );
    this.logger.debug(`Updated SecurityGroups for ${logicalId}`);
  }

  // CloudFormation resets a removed IpAddressType to `ipv4`; a `drift --revert` must not write
  // that reset.
  const newIpType = (
    fromReadback
      ? properties['IpAddressType']
      : clearOnUpdateRemoval(
          properties['IpAddressType'],
          previousProperties['IpAddressType'],
          'ipv4'
        )
  ) as IpAddressType | undefined;
  const oldIpType = previousProperties['IpAddressType'] as IpAddressType | undefined;
  if (newIpType !== undefined && newIpType !== oldIpType) {
    await this.getClient().send(
      new SetIpAddressTypeCommand({
        LoadBalancerArn: physicalId,
        IpAddressType: newIpType,
      })
    );
    this.logger.debug(`Updated IpAddressType for ${logicalId}`);
  }

  const newIpamPool = properties['Ipv4IpamPoolId'] as string | undefined;
  const oldIpamPool = previousProperties['Ipv4IpamPoolId'] as string | undefined;
  if (newIpamPool !== oldIpamPool) {
    await this.getClient().send(
      new ModifyIpPoolsCommand({
        LoadBalancerArn: physicalId,
        ...(newIpamPool !== undefined
          ? { IpamPools: { Ipv4IpamPoolId: newIpamPool } }
          : { RemoveIpamPools: ['ipv4'] }),
      })
    );
    this.logger.debug(
      newIpamPool !== undefined
        ? `Updated Ipv4IpamPoolId for ${logicalId}`
        : `Removed IPAM pool association for ${logicalId}`
    );
  }

  const newCapacity = properties['MinimumLoadBalancerCapacity'] as
    | { CapacityUnits?: number | string }
    | undefined;
  const oldCapacity = previousProperties['MinimumLoadBalancerCapacity'] as
    | { CapacityUnits?: number | string }
    | undefined;
  const newCapacityUnits =
    newCapacity?.CapacityUnits !== undefined ? Number(newCapacity.CapacityUnits) : undefined;
  const oldCapacityUnits =
    oldCapacity?.CapacityUnits !== undefined ? Number(oldCapacity.CapacityUnits) : undefined;
  if (newCapacityUnits !== oldCapacityUnits) {
    await this.getClient().send(
      new ModifyCapacityReservationCommand({
        LoadBalancerArn: physicalId,
        ...(newCapacityUnits !== undefined
          ? { MinimumLoadBalancerCapacity: { CapacityUnits: newCapacityUnits } }
          : { ResetCapacityReservation: true }),
      })
    );
    // Mask the raw value, not the `Number()` result: the masker matches only the declared
    // spelling.
    this.logger.debug(
      newCapacityUnits !== undefined
        ? `Requested capacity reservation of ${maskerOrIdentity(maskSecrets)(
            String(newCapacity?.CapacityUnits)
          )} LCU for ${logicalId}`
        : `Reset capacity reservation for ${logicalId}`
    );
    if (
      newCapacityUnits !== undefined &&
      isTruthyCfnBoolean(properties['EnableCapacityReservationProvisionStabilize']) &&
      process.env['CDKD_NO_WAIT'] !== 'true'
    ) {
      await this.waitForCapacityReservationProvisioned(physicalId, logicalId);
    }
  }

  await this.applyTagDiff(
    physicalId,
    resourceType,
    logicalId,
    previousProperties['Tags'],
    properties['Tags'],
    maskSecrets
  );

  return { physicalId, wasReplaced: false, ...keptFields(resourceType, properties, fromReadback) };
}
