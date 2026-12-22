import {
  type Tenancy,
  type VolumeType,
  type BlockDeviceMapping,
  type EnaSrdSpecificationRequest,
  type InstanceMetadataOptionsRequest,
  type CreditSpecificationRequest,
  type InstanceNetworkInterfaceSpecification,
  type HttpTokensState,
  type InstanceMetadataEndpointState,
  type InstanceMetadataProtocolState,
  type InstanceMetadataTagsState,
  type CpuOptionsRequest,
  type HibernationOptionsRequest,
  type ShutdownBehavior,
  type PrivateDnsNameOptionsRequest,
  type LaunchTemplateSpecification,
  type Placement,
} from '@aws-sdk/client-ec2';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
  configStringRefusal,
} from '../../config-shape.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclaveOptionsRefusal,
  enclaveOptionsRequest,
  instanceIdMemberRefusal,
  instanceZoneNameAndIdRefusal,
  instanceIpv6AddressesRefusal,
  instanceLaunchTemplateRefusal,
  instanceLicenseSpecificationsRefusal,
  instanceSsmAssociationsRefusal,
  instanceVolumesRefusal,
  launchTemplateRequest,
  licenseSpecificationsRequest,
  ssmAssociationsAwsRefusal,
  privateDnsNameOptionsRefusal,
  privateDnsNameOptionsRequest,
} from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  creditSpecificationRefusal,
  enaSrdSpecificationRefusal,
  networkInterfaceBooleansRefusal,
} from './instance-update-guards.js';

/**
 * Launch only: `DeleteOnTermination` defaults to true here; an update must never send that
 * default.
 */
export function buildBlockDeviceMappings(
  this: EC2Provider,
  properties: Record<string, unknown>,
  logicalId: string,
  onUnreadable?: (message: string) => void
): BlockDeviceMapping[] | undefined {
  const mappings = properties['BlockDeviceMappings'] as Array<Record<string, unknown>> | undefined;
  if (!mappings || !Array.isArray(mappings)) return undefined;

  return mappings.map((entry, index) => {
    const m = (entry ?? {}) as Record<string, unknown>;
    const ebs = m['Ebs'] as Record<string, unknown> | undefined;
    const result: BlockDeviceMapping = {
      DeviceName: m['DeviceName'] as string,
    };
    if (typeof m['VirtualName'] === 'string') {
      result.VirtualName = m['VirtualName'];
    }
    if (m['NoDevice'] !== undefined && m['NoDevice'] !== null) {
      result.NoDevice = '';
    }
    if (ebs) {
      const rawDot = ebs['DeleteOnTermination'];
      const dot = coerceCfnBoolean(rawDot);
      if (dot === undefined && rawDot != null) {
        const message = `EC2 Instance ${logicalId}: BlockDeviceMappings[${index}].Ebs.DeleteOnTermination is a ${typeof rawDot} that is neither true nor false. Set it to true or false`;
        if (onUnreadable === undefined) {
          throw new ProvisioningError(
            `${message}; cdkd refuses to launch the volume with a deletion setting it cannot read.`,
            'AWS::EC2::Instance',
            logicalId
          );
        }
        onUnreadable(
          `${message}; the instance is launched with DeleteOnTermination true, the default.`
        );
      }
      result.Ebs = {
        VolumeSize: this.coerceNumber(ebs['VolumeSize']),
        VolumeType: ebs['VolumeType'] as VolumeType | undefined,
        DeleteOnTermination: dot ?? true,
      };
      const rawEncrypted = ebs['Encrypted'];
      const encrypted = coerceCfnBoolean(rawEncrypted);
      if (encrypted === undefined && rawEncrypted !== undefined && rawEncrypted !== null) {
        // Do not echo the value: it may be a masked or resolved secret.
        throw new ProvisioningError(
          `EC2 Instance ${logicalId}: BlockDeviceMappings[${index}].Ebs.Encrypted is a ${typeof rawEncrypted} that is neither true nor false. ` +
            `Set it to true or false (or the strings "true" / "false"); cdkd refuses to create the volume without the declared encryption setting.`,
          'AWS::EC2::Instance',
          logicalId
        );
      }
      if (encrypted !== undefined) result.Ebs.Encrypted = encrypted;
      const iops = this.coerceNumber(ebs['Iops']);
      if (iops !== undefined) result.Ebs.Iops = iops;
      const throughput = this.coerceNumber(ebs['Throughput']);
      if (throughput !== undefined) result.Ebs.Throughput = throughput;
      if (typeof ebs['KmsKeyId'] === 'string') result.Ebs.KmsKeyId = ebs['KmsKeyId'];
      if (typeof ebs['SnapshotId'] === 'string') result.Ebs.SnapshotId = ebs['SnapshotId'];
    }
    return result;
  });
}

export function buildRunInstancesMonitoring(
  this: EC2Provider,
  properties: Record<string, unknown>
): { Enabled: boolean } | undefined {
  const enabled = coerceCfnBoolean(properties['Monitoring']);
  if (enabled === undefined) return undefined;
  return { Enabled: enabled };
}

export function buildMetadataOptions(
  this: EC2Provider,
  properties: Record<string, unknown>
): InstanceMetadataOptionsRequest | undefined {
  const opts = properties['MetadataOptions'] as Record<string, unknown> | undefined;
  if (!opts || typeof opts !== 'object') return undefined;

  const result: InstanceMetadataOptionsRequest = {};
  if (opts['HttpTokens'] !== undefined) {
    result.HttpTokens = opts['HttpTokens'] as HttpTokensState;
  }
  if (opts['HttpEndpoint'] !== undefined) {
    result.HttpEndpoint = opts['HttpEndpoint'] as InstanceMetadataEndpointState;
  }
  if (opts['HttpProtocolIpv6'] !== undefined) {
    result.HttpProtocolIpv6 = opts['HttpProtocolIpv6'] as InstanceMetadataProtocolState;
  }
  if (opts['InstanceMetadataTags'] !== undefined) {
    result.InstanceMetadataTags = opts['InstanceMetadataTags'] as InstanceMetadataTagsState;
  }
  const hopLimit = opts['HttpPutResponseHopLimit'];
  if (hopLimit !== undefined && hopLimit !== null) {
    result.HttpPutResponseHopLimit = Number(hopLimit);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function buildPlacement(
  this: EC2Provider,
  properties: Record<string, unknown>
): Placement | undefined {
  const out: Placement = {};
  const az = properties['AvailabilityZone'];
  if (typeof az === 'string' && az !== '') out.AvailabilityZone = az;
  const azId = properties['AvailabilityZoneId'];
  if (typeof azId === 'string' && azId !== '') out.AvailabilityZoneId = azId;
  const tenancy = properties['Tenancy'];
  if (typeof tenancy === 'string' && tenancy !== '') out.Tenancy = tenancy as Tenancy;
  const group = properties['PlacementGroupName'];
  if (typeof group === 'string' && group !== '') out.GroupName = group;
  const affinity = properties['Affinity'];
  if (typeof affinity === 'string' && affinity !== '') out.Affinity = affinity;
  const hostId = properties['HostId'];
  if (typeof hostId === 'string' && hostId !== '') out.HostId = hostId;
  const hostGroup = properties['HostResourceGroupArn'];
  if (typeof hostGroup === 'string' && hostGroup !== '') out.HostResourceGroupArn = hostGroup;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildNetworkInterfaces(
  this: EC2Provider,
  properties: Record<string, unknown>
): InstanceNetworkInterfaceSpecification[] | undefined {
  const raw = properties['NetworkInterfaces'];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((entry) => {
    const ni = (entry ?? {}) as Record<string, unknown>;
    const spec: InstanceNetworkInterfaceSpecification = {
      DeviceIndex: this.coerceNumber(ni['DeviceIndex']),
      SubnetId: (ni['SubnetId'] as string) ?? undefined,
      Groups: (ni['GroupSet'] as string[]) ?? undefined,
      AssociatePublicIpAddress: coerceCfnBoolean(ni['AssociatePublicIpAddress']),
      AssociateCarrierIpAddress: coerceCfnBoolean(ni['AssociateCarrierIpAddress']),
      DeleteOnTermination: coerceCfnBoolean(ni['DeleteOnTermination']),
      Description: (ni['Description'] as string) ?? undefined,
      NetworkInterfaceId: (ni['NetworkInterfaceId'] as string) ?? undefined,
      PrivateIpAddress: (ni['PrivateIpAddress'] as string) ?? undefined,
      Ipv6AddressCount: this.coerceNumber(ni['Ipv6AddressCount']),
      Ipv6Addresses: Array.isArray(ni['Ipv6Addresses'])
        ? (ni['Ipv6Addresses'] as Array<Record<string, unknown>>).map((a) => ({
            Ipv6Address: (a?.['Ipv6Address'] as string) ?? undefined,
          }))
        : undefined,
      PrivateIpAddresses: Array.isArray(ni['PrivateIpAddresses'])
        ? (ni['PrivateIpAddresses'] as Array<Record<string, unknown>>).map((a) => ({
            Primary: coerceCfnBoolean(a?.['Primary']),
            PrivateIpAddress: (a?.['PrivateIpAddress'] as string) ?? undefined,
          }))
        : undefined,
      SecondaryPrivateIpAddressCount: this.coerceNumber(ni['SecondaryPrivateIpAddressCount']),
    };
    const enaSrd = this.buildEnaSrdSpecification(ni['EnaSrdSpecification']);
    if (enaSrd !== undefined) spec.EnaSrdSpecification = enaSrd;
    return spec;
  });
}

export function buildEnaSrdSpecification(
  this: EC2Provider,
  raw: unknown
): EnaSrdSpecificationRequest | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const spec = raw as Record<string, unknown>;
  const result: EnaSrdSpecificationRequest = {};
  const enabled = coerceCfnBoolean(spec['EnaSrdEnabled']);
  if (enabled !== undefined) result.EnaSrdEnabled = enabled;
  const udp = spec['EnaSrdUdpSpecification'];
  if (udp !== null && typeof udp === 'object') {
    const udpEnabled = coerceCfnBoolean((udp as Record<string, unknown>)['EnaSrdUdpEnabled']);
    if (udpEnabled !== undefined) result.EnaSrdUdpSpecification = { EnaSrdUdpEnabled: udpEnabled };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function coerceNumber(this: EC2Provider, value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

export function buildCreditSpecification(
  this: EC2Provider,
  properties: Record<string, unknown>
): CreditSpecificationRequest | undefined {
  const cpuCredits = this.readCpuCredits(properties['CreditSpecification']);
  if (cpuCredits === undefined) return undefined;
  return { CpuCredits: cpuCredits };
}

export function readCpuCredits(this: EC2Provider, spec: unknown): string | undefined {
  if (!spec || typeof spec !== 'object') return undefined;
  const obj = spec as Record<string, unknown>;
  const raw = obj['CPUCredits'] ?? obj['CpuCredits'];
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Refuse malformed values on rollback replay too: dropping one launches an instance the record
 * never declared.
 */
export function buildLaunchOnlyInstanceOptions(
  this: EC2Provider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): {
  CpuOptions?: CpuOptionsRequest;
  HibernationOptions?: HibernationOptionsRequest;
  InstanceInitiatedShutdownBehavior?: ShutdownBehavior;
  PrivateIpAddress?: string;
  AdditionalInfo?: string;
  Ipv6AddressCount?: number;
  Ipv6Addresses?: Array<{ Ipv6Address: string }>;
  PrivateDnsNameOptions?: PrivateDnsNameOptionsRequest;
  LaunchTemplate?: LaunchTemplateSpecification;
  LicenseSpecifications?: Array<{ LicenseConfigurationArn: string }>;
  KernelId?: string;
  RamdiskId?: string;
  EnclaveOptions?: { Enabled?: boolean };
} {
  const cpu = properties['CpuOptions'];
  const hibernation = properties['HibernationOptions'];
  const refusal =
    configIntegerRefusal(cpu, 'CoreCount', `${resourceType} CpuOptions`, 1) ??
    configIntegerRefusal(cpu, 'ThreadsPerCore', `${resourceType} CpuOptions`, 1) ??
    configBooleanRefusal(hibernation, 'Configured', `${resourceType} HibernationOptions`) ??
    configStringRefusal(properties, 'InstanceInitiatedShutdownBehavior', '', resourceType) ??
    configStringRefusal(properties, 'Tenancy', '', resourceType) ??
    configStringRefusal(properties, 'PlacementGroupName', '', resourceType) ??
    configStringRefusal(properties, 'PrivateIpAddress', '', resourceType) ??
    configBooleanRefusal(properties, 'SourceDestCheck', resourceType) ??
    configBooleanRefusal(properties, 'PropagateTagsToVolumeOnCreation', resourceType) ??
    configStringRefusal(properties, 'AdditionalInfo', '', resourceType) ??
    configIntegerRefusal(properties, 'Ipv6AddressCount', resourceType, 0) ??
    instanceIpv6AddressesRefusal(properties['Ipv6Addresses'], resourceType) ??
    privateDnsNameOptionsRefusal(properties['PrivateDnsNameOptions'], resourceType) ??
    instanceLaunchTemplateRefusal(properties['LaunchTemplate'], resourceType) ??
    instanceVolumesRefusal(properties['Volumes'], resourceType) ??
    instanceLicenseSpecificationsRefusal(properties['LicenseSpecifications'], resourceType) ??
    instanceSsmAssociationsRefusal(properties['SsmAssociations'], resourceType) ??
    ssmAssociationsAwsRefusal(properties, resourceType) ??
    instanceIdMemberRefusal(properties, 'Affinity', resourceType) ??
    instanceIdMemberRefusal(properties, 'HostId', resourceType) ??
    instanceIdMemberRefusal(properties, 'HostResourceGroupArn', resourceType) ??
    instanceIdMemberRefusal(properties, 'KernelId', resourceType) ??
    instanceIdMemberRefusal(properties, 'RamdiskId', resourceType) ??
    enclaveOptionsRefusal(properties['EnclaveOptions'], resourceType) ??
    instanceIdMemberRefusal(properties, 'AvailabilityZoneId', resourceType) ??
    instanceZoneNameAndIdRefusal(properties, resourceType) ??
    creditSpecificationRefusal(properties['CreditSpecification'], resourceType) ??
    configBooleanRefusal(properties, 'Monitoring', resourceType) ??
    enaSrdSpecificationRefusal(properties['NetworkInterfaces'], resourceType) ??
    configBooleanRefusal(properties, 'DisableApiTermination', resourceType) ??
    configBooleanRefusal(properties, 'EbsOptimized', resourceType) ??
    networkInterfaceBooleansRefusal(properties['NetworkInterfaces'], resourceType);
  if (refusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `${refusal}. The instance ${logicalId} was not launched.`,
        resourceType,
        logicalId
      )
    );
  }
  const out: ReturnType<EC2Provider['buildLaunchOnlyInstanceOptions']> = {};
  if (cpu !== undefined && cpu !== null) {
    const block = cpu as Record<string, unknown>;
    const coreCount = coerceCfnInteger(block['CoreCount']);
    const threadsPerCore = coerceCfnInteger(block['ThreadsPerCore']);
    out.CpuOptions = {
      ...(coreCount !== undefined && { CoreCount: coreCount }),
      ...(threadsPerCore !== undefined && { ThreadsPerCore: threadsPerCore }),
    };
  }
  if (hibernation !== undefined && hibernation !== null) {
    const configured = coerceCfnBoolean((hibernation as Record<string, unknown>)['Configured']);
    out.HibernationOptions = configured === undefined ? {} : { Configured: configured };
  }
  const shutdown = properties['InstanceInitiatedShutdownBehavior'];
  if (typeof shutdown === 'string' && shutdown !== '') {
    out.InstanceInitiatedShutdownBehavior = shutdown as ShutdownBehavior;
  }
  const privateIp = properties['PrivateIpAddress'];
  if (typeof privateIp === 'string' && privateIp !== '') out.PrivateIpAddress = privateIp;
  const additionalInfo = properties['AdditionalInfo'];
  if (typeof additionalInfo === 'string' && additionalInfo !== '') {
    out.AdditionalInfo = additionalInfo;
  }
  const ipv6Count = coerceCfnInteger(properties['Ipv6AddressCount']);
  if (ipv6Count !== undefined) out.Ipv6AddressCount = ipv6Count;
  const ipv6Addresses = properties['Ipv6Addresses'];
  if (Array.isArray(ipv6Addresses)) {
    out.Ipv6Addresses = ipv6Addresses.map((a) => ({
      Ipv6Address: (a as Record<string, unknown>)['Ipv6Address'] as string,
    }));
  }
  const dnsOptions = privateDnsNameOptionsRequest(properties['PrivateDnsNameOptions']);
  if (dnsOptions !== undefined) out.PrivateDnsNameOptions = dnsOptions;
  const launchTemplate = launchTemplateRequest(properties['LaunchTemplate']);
  if (launchTemplate !== undefined) out.LaunchTemplate = launchTemplate;
  const licenses = licenseSpecificationsRequest(properties['LicenseSpecifications']);
  if (licenses !== undefined) out.LicenseSpecifications = licenses;
  const kernelId = properties['KernelId'];
  if (typeof kernelId === 'string' && kernelId !== '') out.KernelId = kernelId;
  const ramdiskId = properties['RamdiskId'];
  if (typeof ramdiskId === 'string' && ramdiskId !== '') out.RamdiskId = ramdiskId;
  const enclave = enclaveOptionsRequest(properties['EnclaveOptions']);
  if (enclave !== undefined) out.EnclaveOptions = enclave;
  return out;
}

export const instanceBuildMethods = {
  buildBlockDeviceMappings,
  buildRunInstancesMonitoring,
  buildMetadataOptions,
  buildPlacement,
  buildNetworkInterfaces,
  buildEnaSrdSpecification,
  coerceNumber,
  buildCreditSpecification,
  readCpuCredits,
  buildLaunchOnlyInstanceOptions,
};
