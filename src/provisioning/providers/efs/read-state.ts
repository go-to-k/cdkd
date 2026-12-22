import type { EFSProvider } from '../efs-provider.js';
import {
  DescribeMountTargetsCommand,
  DescribeFileSystemsCommand,
  DescribeAccessPointsCommand,
  DescribeLifecycleConfigurationCommand,
  DescribeBackupPolicyCommand,
  DescribeMountTargetSecurityGroupsCommand,
  DescribeFileSystemPolicyCommand,
  FileSystemNotFound,
  MountTargetNotFound,
  AccessPointNotFound,
} from '@aws-sdk/client-efs';
import { definedAttributes } from '../../attribute-map.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
  type ResourceNotFound,
} from '../../../types/resource.js';
import {
  declaredMemberDocument,
  efsPolicyMatchesDeclared,
  type MemberRead,
  memberReadFailure,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';

async function readFileSystemPolicy(
  this: EFSProvider,
  physicalId: string
): Promise<MemberRead<unknown>> {
  let policy: string | undefined;
  try {
    policy = (
      await this.getClient().send(new DescribeFileSystemPolicyCommand({ FileSystemId: physicalId }))
    ).Policy;
  } catch (err) {
    if ((err as { name?: string }).name === 'PolicyNotFound') return 'absent';
    throw err;
  }
  if (policy === undefined) return 'failed';
  try {
    return { value: JSON.parse(policy) as unknown };
  } catch {
    return { value: policy };
  }
}

export async function readFileSystem(
  this: EFSProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext,
  logicalId = physicalId
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let fs;
  let listed: readonly unknown[] | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeFileSystemsCommand({ FileSystemId: physicalId })
    );
    listed = resp.FileSystems;
    fs = resp.FileSystems?.[0];
  } catch (err) {
    if (err instanceof FileSystemNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!fs) return listed?.length === 0 ? RESOURCE_NOT_FOUND : undefined;

  const result: Record<string, unknown> = {};
  if (fs.PerformanceMode !== undefined) result['PerformanceMode'] = fs.PerformanceMode;
  if (fs.ThroughputMode !== undefined) result['ThroughputMode'] = fs.ThroughputMode;
  if (fs.Encrypted !== undefined) result['Encrypted'] = fs.Encrypted;
  if (fs.KmsKeyId !== undefined) result['KmsKeyId'] = fs.KmsKeyId;
  if (fs.ProvisionedThroughputInMibps !== undefined) {
    result['ProvisionedThroughputInMibps'] = fs.ProvisionedThroughputInMibps;
  }
  if (fs.AvailabilityZoneName !== undefined) {
    result['AvailabilityZoneName'] = fs.AvailabilityZoneName;
  }
  if (fs.FileSystemProtection?.ReplicationOverwriteProtection !== undefined) {
    result['FileSystemProtection'] = {
      ReplicationOverwriteProtection: fs.FileSystemProtection.ReplicationOverwriteProtection,
    };
  }

  try {
    const resp = await this.getClient().send(
      new DescribeLifecycleConfigurationCommand({ FileSystemId: physicalId })
    );
    const policies = resp.LifecyclePolicies ?? [];
    if (policies.length > 0) {
      result['LifecyclePolicies'] = policies.map((p) => {
        const out: Record<string, unknown> = {};
        if (p.TransitionToIA !== undefined) out['TransitionToIA'] = p.TransitionToIA;
        if (p.TransitionToPrimaryStorageClass !== undefined) {
          out['TransitionToPrimaryStorageClass'] = p.TransitionToPrimaryStorageClass;
        }
        if (p.TransitionToArchive !== undefined) {
          out['TransitionToArchive'] = p.TransitionToArchive;
        }
        return out;
      });
    }
  } catch (err) {
    // EFS may answer PolicyNotFound for "none set"; other failures must throw, since drift never
    // compares an omitted key.
    if (err instanceof FileSystemNotFound) return RESOURCE_NOT_FOUND;
    if ((err as { name?: string }).name !== 'PolicyNotFound') throw err;
  }

  try {
    const resp = await this.getClient().send(
      new DescribeBackupPolicyCommand({ FileSystemId: physicalId })
    );
    if (resp.BackupPolicy?.Status !== undefined) {
      result['BackupPolicy'] = { Status: resp.BackupPolicy.Status };
    }
  } catch (err) {
    if (err instanceof FileSystemNotFound) return RESOURCE_NOT_FOUND;
    // PolicyNotFound (e.g. One Zone) and ValidationException (no AWS Backup in the Region) both
    // mean "not configured".
    const name = (err as { name?: string }).name;
    if (name !== 'PolicyNotFound' && name !== 'ValidationException') throw err;
  }

  let policy: MemberRead<unknown>;
  let policyError: unknown;
  let policyFailed = false;
  try {
    policy = await readFileSystemPolicy.call(this, physicalId);
  } catch (err) {
    if (err instanceof FileSystemNotFound) return RESOURCE_NOT_FOUND;
    policy = memberReadFailure(err);
    policyError = err;
    policyFailed = true;
  }
  const declared =
    context?.afterOwnWrite === true
      ? declaredMemberDocument(properties?.['FileSystemPolicy'])
      : undefined;
  if (declared !== undefined) {
    policy = await settleDeclaredMember(
      policy,
      () => readFileSystemPolicy.call(this, physicalId),
      (document) => efsPolicyMatchesDeclared(document, declared, physicalId),
      declared,
      this.ownWriteRereadDelaysMs,
      () => warnUnsettledMember(this.logger, logicalId, 'AWS::EFS::FileSystem', 'FileSystemPolicy')
    );
  }
  if (policyFailed && (policy === 'failed' || policy === 'refused')) throw policyError;
  if (typeof policy === 'object') result['FileSystemPolicy'] = policy.value;

  const tags = normalizeAwsTagsToCfn(fs.Tags);
  result['FileSystemTags'] = tags;

  return result;
}

export async function readAccessPoint(
  this: EFSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let ap;
  let listed: readonly unknown[] | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeAccessPointsCommand({ AccessPointId: physicalId })
    );
    listed = resp.AccessPoints;
    ap = resp.AccessPoints?.[0];
  } catch (err) {
    if (err instanceof AccessPointNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!ap) return listed?.length === 0 ? RESOURCE_NOT_FOUND : undefined;

  const result: Record<string, unknown> = {};
  if (ap.FileSystemId !== undefined) result['FileSystemId'] = ap.FileSystemId;
  if (ap.PosixUser) {
    const posix: Record<string, unknown> = {};
    if (ap.PosixUser.Uid !== undefined) posix['Uid'] = ap.PosixUser.Uid;
    if (ap.PosixUser.Gid !== undefined) posix['Gid'] = ap.PosixUser.Gid;
    if (ap.PosixUser.SecondaryGids && ap.PosixUser.SecondaryGids.length > 0) {
      posix['SecondaryGids'] = [...ap.PosixUser.SecondaryGids];
    }
    if (Object.keys(posix).length > 0) result['PosixUser'] = posix;
  }
  if (ap.RootDirectory) {
    const root: Record<string, unknown> = {};
    if (ap.RootDirectory.Path !== undefined) root['Path'] = ap.RootDirectory.Path;
    if (ap.RootDirectory.CreationInfo) {
      const ci: Record<string, unknown> = {};
      if (ap.RootDirectory.CreationInfo.OwnerUid !== undefined) {
        ci['OwnerUid'] = ap.RootDirectory.CreationInfo.OwnerUid;
      }
      if (ap.RootDirectory.CreationInfo.OwnerGid !== undefined) {
        ci['OwnerGid'] = ap.RootDirectory.CreationInfo.OwnerGid;
      }
      if (ap.RootDirectory.CreationInfo.Permissions !== undefined) {
        ci['Permissions'] = ap.RootDirectory.CreationInfo.Permissions;
      }
      if (Object.keys(ci).length > 0) root['CreationInfo'] = ci;
    }
    if (Object.keys(root).length > 0) result['RootDirectory'] = root;
  }
  result['AccessPointTags'] = normalizeAwsTagsToCfn(ap.Tags);
  return result;
}

export async function readMountTarget(
  this: EFSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let mt;
  let listed: readonly unknown[] | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeMountTargetsCommand({ MountTargetId: physicalId })
    );
    listed = resp.MountTargets;
    mt = resp.MountTargets?.[0];
  } catch (err) {
    if (err instanceof MountTargetNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!mt) return listed?.length === 0 ? RESOURCE_NOT_FOUND : undefined;

  const result: Record<string, unknown> = {};
  if (mt.FileSystemId !== undefined) result['FileSystemId'] = mt.FileSystemId;
  if (mt.SubnetId !== undefined) result['SubnetId'] = mt.SubnetId;
  if (mt.IpAddress !== undefined) result['IpAddress'] = mt.IpAddress;
  if (mt.Ipv6Address !== undefined) result['Ipv6Address'] = mt.Ipv6Address;
  if (mt.IpAddress !== undefined || mt.Ipv6Address !== undefined) {
    result['IpAddressType'] =
      mt.IpAddress === undefined
        ? 'IPV6_ONLY'
        : mt.Ipv6Address === undefined
          ? 'IPV4_ONLY'
          : 'DUAL_STACK';
  }

  // Emit [] when AWS reports no groups, so an out-of-band add is detectable as drift.
  let securityGroups: string[] = [];
  try {
    const sgResp = await this.getClient().send(
      new DescribeMountTargetSecurityGroupsCommand({
        MountTargetId: physicalId,
      })
    );
    securityGroups = (sgResp.SecurityGroups ?? []).filter(
      (s): s is string => typeof s === 'string'
    );
  } catch (err) {
    if (!(err instanceof MountTargetNotFound)) throw err;
  }
  result['SecurityGroups'] = securityGroups;

  return result;
}

export async function importFileSystem(
  this: EFSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeFileSystemsCommand({ FileSystemId: input.knownPhysicalId })
      );
      const fs = resp.FileSystems?.[0];
      return fs?.FileSystemId ? { physicalId: fs.FileSystemId, attributes: {} } : null;
    } catch (err) {
      if (err instanceof FileSystemNotFound) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so no real resource has that tag.
  return null;
}

export async function importMountTarget(
  this: EFSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) return null;
  let resp;
  try {
    resp = await this.getClient().send(
      new DescribeMountTargetsCommand({ MountTargetId: input.knownPhysicalId })
    );
  } catch (err) {
    if (err instanceof MountTargetNotFound) return null;
    throw err;
  }
  const mt = resp.MountTargets?.[0];
  return mt?.MountTargetId
    ? {
        physicalId: mt.MountTargetId,
        attributes: definedAttributes({ IpAddress: mt.IpAddress }),
      }
    : null;
}

export async function importAccessPoint(
  this: EFSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeAccessPointsCommand({
          AccessPointId: input.knownPhysicalId,
        })
      );
      const ap = resp.AccessPoints?.[0];
      return ap?.AccessPointId
        ? {
            physicalId: ap.AccessPointId,
            attributes: definedAttributes({
              Arn: ap.AccessPointArn,
              AccessPointId: ap.AccessPointId,
            }),
          }
        : null;
    } catch (err) {
      if (err instanceof AccessPointNotFound) return null;
      throw err;
    }
  }

  return null;
}
