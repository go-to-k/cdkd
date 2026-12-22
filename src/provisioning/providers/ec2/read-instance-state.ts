import {
  DescribeInstancesCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  DescribeInstanceCreditSpecificationsCommand,
  DescribeVolumesCommand,
  DescribeInstanceAttributeCommand,
  type Instance,
  type Volume,
} from '@aws-sdk/client-ec2';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  instanceSsmAssociationEntries,
  instanceSsmAssociationsRefusal,
  instanceVolumeEntries,
  instanceVolumesRefusal,
} from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import { isNamedError } from './common.js';
import { recordDetectedInstanceVolumes } from './instance-volume-identity.js';
import {
  readDeclaredInstanceIpv6,
  readDeclaredNetworkInterfaces,
} from './read-instance-network-interfaces.js';
import { inDeclaredOrder } from '../../declared-order.js';
import {
  recordedSecrecyOf,
  type RecordedProvenanceFields,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';

const INVALID_INSTANCE_NOT_FOUND: ReadonlySet<string> = new Set(['InvalidInstanceID.NotFound']);
const INVALID_VOLUME_NOT_FOUND: ReadonlySet<string> = new Set(['InvalidVolume.NotFound']);
const CREDIT_SPECIFICATION_NOT_APPLICABLE: ReadonlySet<string> = new Set([
  'InvalidInstanceID.NotFound',
  'UnsupportedOperation',
]);

export async function readInstanceCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  provenance?: RecordedProvenanceFields
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeInstancesCommand({ InstanceIds: [physicalId] })
  );
  const instance = resp.Reservations?.[0]?.Instances?.[0];
  if (
    !instance ||
    instance.State?.Name === 'terminated' ||
    instance.State?.Name === 'shutting-down'
  ) {
    return RESOURCE_NOT_FOUND;
  }
  try {
    return await readInstanceDetails.call(this, physicalId, instance, properties, provenance);
  } catch (err) {
    if (!isNamedError(err, INVALID_INSTANCE_NOT_FOUND)) markInstanceSubReadFailure(err);
    throw err;
  }
}

/**
 * Per-property read errors must fail the read: their not-found must not report the instance as
 * gone.
 */
const instanceSubReadFailures = new WeakSet<object>();

function markInstanceSubReadFailure(err: unknown): void {
  if (typeof err === 'object' && err !== null) instanceSubReadFailures.add(err);
}

export function isInstanceSubReadFailure(err: unknown): boolean {
  return typeof err === 'object' && err !== null && instanceSubReadFailures.has(err);
}

async function readInstanceDetails(
  this: EC2Provider,
  physicalId: string,
  instance: Instance,
  properties: Record<string, unknown> | undefined,
  provenance: RecordedProvenanceFields | undefined
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  if (instance.ImageId !== undefined) result['ImageId'] = instance.ImageId;
  if (instance.InstanceType !== undefined) result['InstanceType'] = instance.InstanceType;
  if (instance.KeyName !== undefined) result['KeyName'] = instance.KeyName;
  if (instance.SubnetId !== undefined) result['SubnetId'] = instance.SubnetId;

  result['SecurityGroupIds'] = (instance.SecurityGroups ?? [])
    .map((g) => g.GroupId)
    .filter((id): id is string => typeof id === 'string')
    .sort();
  if (properties?.['SecurityGroups'] != null) {
    result['SecurityGroups'] = inDeclaredOrder(
      (instance.SecurityGroups ?? []).flatMap((g) =>
        typeof g.GroupName === 'string' ? [g.GroupName] : []
      ),
      (name) => name,
      Array.isArray(properties['SecurityGroups']) ? properties['SecurityGroups'] : undefined
    );
  }

  if (instance.PrivateIpAddress !== undefined) {
    result['PrivateIpAddress'] = instance.PrivateIpAddress;
  }

  if (instance.SourceDestCheck !== undefined) {
    result['SourceDestCheck'] = instance.SourceDestCheck;
  }

  if (instance.Placement?.AvailabilityZone !== undefined) {
    result['AvailabilityZone'] = instance.Placement.AvailabilityZone;
  }
  if (instance.Placement?.AvailabilityZoneId !== undefined) {
    result['AvailabilityZoneId'] = instance.Placement.AvailabilityZoneId;
  }

  const monitoringState = instance.Monitoring?.State;
  result['Monitoring'] = monitoringState === 'enabled' || monitoringState === 'pending';

  if (instance.EbsOptimized !== undefined) {
    result['EbsOptimized'] = instance.EbsOptimized;
  }

  const md = instance.MetadataOptions;
  if (md !== undefined) {
    const out: Record<string, unknown> = {};
    if (md.HttpTokens !== undefined) out['HttpTokens'] = md.HttpTokens;
    if (md.HttpPutResponseHopLimit !== undefined) {
      out['HttpPutResponseHopLimit'] = md.HttpPutResponseHopLimit;
    }
    if (md.HttpEndpoint !== undefined) out['HttpEndpoint'] = md.HttpEndpoint;
    if (md.HttpProtocolIpv6 !== undefined) out['HttpProtocolIpv6'] = md.HttpProtocolIpv6;
    if (md.InstanceMetadataTags !== undefined) {
      out['InstanceMetadataTags'] = md.InstanceMetadataTags;
    }
    if (Object.keys(out).length > 0) result['MetadataOptions'] = out;
  }

  if (instance.CpuOptions !== undefined) {
    const cpu: Record<string, unknown> = {};
    if (instance.CpuOptions.CoreCount !== undefined)
      cpu['CoreCount'] = instance.CpuOptions.CoreCount;
    if (instance.CpuOptions.ThreadsPerCore !== undefined) {
      cpu['ThreadsPerCore'] = instance.CpuOptions.ThreadsPerCore;
    }
    if (Object.keys(cpu).length > 0) result['CpuOptions'] = cpu;
  }
  if (instance.HibernationOptions?.Configured !== undefined) {
    result['HibernationOptions'] = { Configured: instance.HibernationOptions.Configured };
  }
  const dnsOptions = instance.PrivateDnsNameOptions;
  if (dnsOptions !== undefined) {
    const dns: Record<string, unknown> = {};
    if (dnsOptions.HostnameType !== undefined) dns['HostnameType'] = dnsOptions.HostnameType;
    if (dnsOptions.EnableResourceNameDnsARecord !== undefined) {
      dns['EnableResourceNameDnsARecord'] = dnsOptions.EnableResourceNameDnsARecord;
    }
    if (dnsOptions.EnableResourceNameDnsAAAARecord !== undefined) {
      dns['EnableResourceNameDnsAAAARecord'] = dnsOptions.EnableResourceNameDnsAAAARecord;
    }
    if (Object.keys(dns).length > 0) result['PrivateDnsNameOptions'] = dns;
  }

  if (instance.Placement?.Tenancy !== undefined) {
    result['Tenancy'] = instance.Placement.Tenancy;
  }
  if (typeof instance.Placement?.GroupName === 'string' && instance.Placement.GroupName !== '') {
    result['PlacementGroupName'] = instance.Placement.GroupName;
  }
  const placementReads = [
    ['Affinity', instance.Placement?.Affinity],
    ['HostId', instance.Placement?.HostId],
    ['HostResourceGroupArn', instance.Placement?.HostResourceGroupArn],
    ['KernelId', instance.KernelId],
    ['RamdiskId', instance.RamdiskId],
  ] as const;
  for (const [key, value] of placementReads) {
    if (typeof value === 'string' && value !== '') result[key] = value;
  }
  if (instance.EnclaveOptions?.Enabled !== undefined) {
    result['EnclaveOptions'] = { Enabled: instance.EnclaveOptions.Enabled };
  }

  if (instance.IamInstanceProfile?.Arn !== undefined) {
    result['IamInstanceProfile'] = instance.IamInstanceProfile.Arn;
  } else if (process.env['CDKD_NO_WAIT'] === 'true' && instance.State?.Name === 'pending') {
    // A pending --no-wait instance may not show its profile yet, and a key missing from the
    // baseline is never drift-checked.
    const assoc = await this.ec2Client.send(
      new DescribeIamInstanceProfileAssociationsCommand({
        Filters: [{ Name: 'instance-id', Values: [physicalId] }],
      })
    );
    const live = assoc.IamInstanceProfileAssociations?.find(
      (a) => a.State === 'associated' || a.State === 'associating'
    );
    if (live?.IamInstanceProfile?.Arn !== undefined) {
      result['IamInstanceProfile'] = live.IamInstanceProfile.Arn;
    }
  }

  const ebsMappings = (instance.BlockDeviceMappings ?? []).filter(
    (m) => m.Ebs?.VolumeId !== undefined
  );
  const volumeIds = ebsMappings.map((m) => m.Ebs!.VolumeId!);
  let volumesById: Map<string, Volume> = new Map();
  if (volumeIds.length > 0) {
    try {
      const volResp = await this.ec2Client.send(
        new DescribeVolumesCommand({ VolumeIds: volumeIds })
      );
      for (const v of volResp.Volumes ?? []) {
        if (v.VolumeId !== undefined) volumesById.set(v.VolumeId, v);
      }
    } catch (err) {
      if (!isNamedError(err, INVALID_VOLUME_NOT_FOUND)) throw err;
      volumesById = new Map();
    }
  }

  const blockMappings: Array<Record<string, unknown>> = [];
  for (const m of instance.BlockDeviceMappings ?? []) {
    const out: Record<string, unknown> = {};
    if (m.DeviceName !== undefined) out['DeviceName'] = m.DeviceName;

    if (m.Ebs?.VolumeId !== undefined) {
      const ebs: Record<string, unknown> = {};
      if (m.Ebs.DeleteOnTermination !== undefined) {
        ebs['DeleteOnTermination'] = m.Ebs.DeleteOnTermination;
      }
      const vol = volumesById.get(m.Ebs.VolumeId);
      if (vol !== undefined) {
        if (vol.VolumeType !== undefined) ebs['VolumeType'] = vol.VolumeType;
        if (vol.Size !== undefined) ebs['VolumeSize'] = vol.Size;
        if (vol.Iops !== undefined) ebs['Iops'] = vol.Iops;
        if (vol.Throughput !== undefined) ebs['Throughput'] = vol.Throughput;
        if (vol.Encrypted !== undefined) ebs['Encrypted'] = vol.Encrypted;
        if (vol.KmsKeyId !== undefined) ebs['KmsKeyId'] = vol.KmsKeyId;
        if (vol.SnapshotId !== undefined) ebs['SnapshotId'] = vol.SnapshotId;
      }
      out['Ebs'] = ebs;
    }
    blockMappings.push(out);
  }
  const declaredDevices = declaredBlockDeviceNames(properties);
  const isDeclared = (m: Record<string, unknown>): boolean =>
    declaredDevices !== undefined &&
    typeof m['DeviceName'] === 'string' &&
    declaredDevices.has(m['DeviceName']);
  result['BlockDeviceMappings'] =
    blockMappings.some(isDeclared) || declaresOnlyUnreportedDevices(properties)
      ? blockMappings.filter(isDeclared)
      : blockMappings;

  if (
    Array.isArray(properties?.['Volumes']) &&
    instanceVolumesRefusal(properties['Volumes'], 'AWS::EC2::Instance') === undefined
  ) {
    const declaredIds = instanceVolumeEntries(properties['Volumes'])
      .map((v) => v.VolumeId)
      .filter((id) => typeof id === 'string');
    const attached = (instance.BlockDeviceMappings ?? []).filter(
      (m) =>
        m.Ebs?.VolumeId !== undefined &&
        m.DeviceName !== undefined &&
        declaredIds.includes(m.Ebs.VolumeId)
    );
    result['Volumes'] = attached
      .sort((a, b) => declaredIds.indexOf(a.Ebs!.VolumeId!) - declaredIds.indexOf(b.Ebs!.VolumeId!))
      .map((m) => ({ Device: m.DeviceName!, VolumeId: m.Ebs!.VolumeId! }));
  }

  const networkInterfaces = readDeclaredNetworkInterfaces(instance, properties);
  if (networkInterfaces !== undefined) result['NetworkInterfaces'] = networkInterfaces;
  Object.assign(result, readDeclaredInstanceIpv6(instance, properties));

  if (
    Array.isArray(properties?.['SsmAssociations']) &&
    instanceSsmAssociationsRefusal(properties['SsmAssociations'], 'AWS::EC2::Instance') ===
      undefined
  ) {
    result['SsmAssociations'] = await this.readInstanceSsmAssociations(
      physicalId,
      instanceSsmAssociationEntries(properties['SsmAssociations'])
    );
  }

  result['Tags'] = normalizeAwsTagsToCfn(instance.Tags);

  try {
    const attrResp = await this.ec2Client.send(
      new DescribeInstanceAttributeCommand({
        InstanceId: physicalId,
        Attribute: 'disableApiTermination',
      })
    );
    if (attrResp.DisableApiTermination?.Value !== undefined) {
      result['DisableApiTermination'] = attrResp.DisableApiTermination.Value;
    }
  } catch (err) {
    if (!isNamedError(err, INVALID_INSTANCE_NOT_FOUND)) throw err;
  }

  if (properties?.['UserData'] != null && !userDataUnreadable(properties, provenance)) {
    const attrResp = await this.ec2Client.send(
      new DescribeInstanceAttributeCommand({ InstanceId: physicalId, Attribute: 'userData' })
    );
    if (attrResp.UserData?.Value !== undefined) result['UserData'] = attrResp.UserData.Value;
  }

  if (properties?.['InstanceInitiatedShutdownBehavior'] !== undefined) {
    try {
      const attrResp = await this.ec2Client.send(
        new DescribeInstanceAttributeCommand({
          InstanceId: physicalId,
          Attribute: 'instanceInitiatedShutdownBehavior',
        })
      );
      if (attrResp.InstanceInitiatedShutdownBehavior?.Value !== undefined) {
        result['InstanceInitiatedShutdownBehavior'] =
          attrResp.InstanceInitiatedShutdownBehavior.Value;
      }
    } catch (err) {
      if (!isNamedError(err, INVALID_INSTANCE_NOT_FOUND)) throw err;
    }
  }

  try {
    const creditResp = await this.ec2Client.send(
      new DescribeInstanceCreditSpecificationsCommand({ InstanceIds: [physicalId] })
    );
    const cpuCredits = creditResp.InstanceCreditSpecifications?.[0]?.CpuCredits;
    if (cpuCredits !== undefined) {
      result['CreditSpecification'] = { CPUCredits: cpuCredits };
    }
  } catch (err) {
    if (!isNamedError(err, CREDIT_SPECIFICATION_NOT_APPLICABLE)) throw err;
  }

  // Record only after the read completes: a read that throws must record nothing.
  recordDetectedInstanceVolumes(physicalId, instance, result['BlockDeviceMappings']);
  return result;
}

/** `undefined` means do not narrow: an unreadable declaration must not hide a live mapping. */
export function declaredBlockDeviceNames(
  properties: Record<string, unknown> | undefined
): ReadonlySet<string> | undefined {
  const declared = properties?.['BlockDeviceMappings'];
  if (!Array.isArray(declared)) return undefined;
  const names = new Set<string>();
  for (const entry of declared) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const name = (entry as Record<string, unknown>)['DeviceName'];
    if (typeof name !== 'string') return undefined;
    names.add(name);
  }
  return names;
}

export function declaredUnreportedDeviceNames(
  properties: Record<string, unknown> | undefined
): ReadonlySet<string> | undefined {
  if (declaredBlockDeviceNames(properties) === undefined) return undefined;
  const names = new Set<string>();
  for (const entry of properties!['BlockDeviceMappings'] as Array<Record<string, unknown>>) {
    const present = (key: string): boolean => entry[key] !== undefined && entry[key] !== null;
    if (!present('Ebs') && (present('NoDevice') || present('VirtualName'))) {
      names.add(entry['DeviceName'] as string);
    }
  }
  return names;
}

export function declaresOnlyUnreportedDevices(
  properties: Record<string, unknown> | undefined
): boolean {
  const declared = declaredBlockDeviceNames(properties);
  const unreported = declaredUnreportedDeviceNames(properties);
  return (
    declared !== undefined &&
    unreported !== undefined &&
    declared.size > 0 &&
    unreported.size === declared.size
  );
}

export const readInstanceStateMethods = { readInstanceCurrentState };

export function userDataUnreadable(
  properties: Record<string, unknown> | undefined,
  provenance: RecordedProvenanceFields | undefined
): boolean {
  return (
    recordedSecrecyOf({ ...provenance, properties }, { field: 'properties', key: 'UserData' }) !==
    'clear'
  );
}
