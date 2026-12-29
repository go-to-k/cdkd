import {
  type Affinity,
  type Instance,
  type HostnameType,
  type PrivateDnsNameOptionsRequest,
  type LaunchTemplateSpecification,
} from '@aws-sdk/client-ec2';
import { isDeepStrictEqual } from 'node:util';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { coerceCfnBoolean, configBooleanRefusal, configStringRefusal } from '../../config-shape.js';
import { definedAttributes } from '../../attribute-map.js';
import { isSettledInstanceState } from '../../ec2-instance-state.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { markRefusedBeforeApplying } from '../../../deployment/prior-attempt-scope.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { sameCreateOnlySent } from './common.js';
import { foldNetworkInterfacesSent } from './read-instance-network-interfaces.js';

export const INSTANCE_STATE_WAIT_CAP_MS = 15 * 60 * 1000;
export const INSTANCE_STATE_POLL_MS = 5000;
export const VOLUME_ATTACHMENT_WAIT_CAP_MS = 10 * 60 * 1000;
export const VOLUME_ATTACHMENT_POLL_MS = 2000;
export const SSM_ASSOCIATION_ROLE_WAIT_CAP_MS = 5 * 60 * 1000;
export const SSM_ASSOCIATION_ROLE_POLL_MS = 3000;
export const VOLUME_ATTACHMENT_NONE_READS = 15;
export const VOLUME_NOT_FOUND_NAMES: ReadonlySet<string> = new Set(['InvalidVolume.NotFound']);
export const STOPPED_AFTER_START_READS = 3;
export const PROFILE_DISASSOCIATING_POLLS = 15;
export const PROFILE_DISASSOCIATING_DELAY_MS = 2000;

export function refusedBeforeApplying<E extends Error>(error: E): E {
  return markRefusedBeforeApplying(markNonRetryable(error));
}
export const STOPPABLE_INSTANCE_STATES = new Set(['pending', 'running', 'stopping', 'stopped']);
export const instancesLeftStoppedByCdkd = new Set<string>();
export const instanceStoppedAfterStart = new WeakSet<object>();

export interface InstanceMemberPlan {
  instanceType?: string;
  /** Raw user-data bytes; empty for a removed UserData. */
  userData?: Uint8Array;
  profile?: { kind: 'set'; arn?: string; name?: string } | { kind: 'remove' };
  securityGroups?: { kind: 'set'; ids: string[] } | { kind: 'vpc-default' };
  deleteOnTermination?: Array<{ DeviceName: string; DeleteOnTermination: boolean }>;
  deleteOnTerminationWithheld?: string;
  deleteOnTerminationProof?: {
    imageId: string;
    volumes: Array<{ DeviceName: string; VolumeId: string }>;
  };
  shutdownBehavior?: string;
  sourceDestCheck?: boolean;
  tenancyAddition?: { value: string; replaying: boolean };
  privateDnsNameOptions?: {
    PrivateDnsHostnameType?: HostnameType;
    EnableResourceNameDnsARecord?: boolean;
    EnableResourceNameDnsAAAARecord?: boolean;
  };
  volumes?: { detach: InstanceVolume[]; attach: InstanceVolume[] };
  /** What the engine named as unchanged, so that no call sends it. */
  leftOut?: string[];
  ssmAssociation?: {
    documentNames: string[];
    recordUnreadable: boolean;
    create: InstanceSsmAssociation | undefined;
  };
  placement?: { Affinity?: Affinity; HostId?: string };
  kernelId?: string;
  ramdiskId?: string;
  ebsOptimized?: boolean;
}

export function instanceStopMembers(plan: InstanceMemberPlan): string[] {
  return [
    plan.instanceType !== undefined ? 'InstanceType' : '',
    plan.userData !== undefined ? 'UserData' : '',
    plan.privateDnsNameOptions?.PrivateDnsHostnameType !== undefined
      ? 'PrivateDnsNameOptions.HostnameType'
      : '',
    plan.placement?.Affinity !== undefined ? 'Affinity' : '',
    plan.placement?.HostId !== undefined ? 'HostId' : '',
    plan.kernelId !== undefined ? 'KernelId' : '',
    plan.ramdiskId !== undefined ? 'RamdiskId' : '',
    plan.ebsOptimized !== undefined ? 'EbsOptimized' : '',
  ].filter(Boolean);
}

/**
 * A {{resolve:...}} token or redaction mask from a state record; sending it would write the
 * stand-in onto the instance.
 */
export function isRecordedStandIn(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(isRecordedStandIn);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(isRecordedStandIn);
  }
  return (
    typeof value === 'string' && (value === SECRET_MASK || dynamicReferenceTokens(value).length > 0)
  );
}

export function instanceProfileKey(value: unknown): string | undefined {
  const fromArn = (arn: string): string => arn.slice(arn.lastIndexOf('/') + 1);
  if (typeof value === 'string') {
    const v = value.trim();
    if (v === '') return undefined;
    return v.startsWith('arn:') ? fromArn(v) : v;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj['Name'] === 'string' && obj['Name'] !== '') return obj['Name'];
    if (typeof obj['Arn'] === 'string' && obj['Arn'] !== '') return fromArn(obj['Arn']);
  }
  return undefined;
}

export function sameStringSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  const sa = new Set(a.map(String));
  const sb = new Set(b.map(String));
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

const TRANSITIONAL_INSTANCE_STATES: ReadonlySet<string> = new Set([
  'pending',
  'stopping',
  'shutting-down',
]);

/**
 * `pending`: an empty public member is unknown, so omit it (a stored '' blocks the live re-read).
 * Settled: '' is the real value.
 */
export function describedInstanceAttributes(
  instanceId: string,
  instance: Instance | undefined,
  options: { waited?: boolean } = {}
): Record<string, unknown> {
  const stateName = instance?.State?.Name;
  const settled = isSettledInstanceState(stateName);
  // CloudFormation passes State.Code as a string; record no State during a transition.
  const state =
    settled &&
    stateName !== undefined &&
    options.waited !== false &&
    !TRANSITIONAL_INSTANCE_STATES.has(stateName) &&
    instance?.State?.Code !== undefined
      ? { Code: String(instance.State.Code), Name: stateName }
      : undefined;
  const publicMember = (value: string | undefined): string | undefined =>
    settled ? (value ?? '') : value || undefined;
  return definedAttributes({
    InstanceId: instanceId,
    PrivateIp: instance?.PrivateIpAddress,
    PublicIp: publicMember(instance?.PublicIpAddress),
    PrivateDnsName: instance?.PrivateDnsName,
    PublicDnsName: publicMember(instance?.PublicDnsName),
    AvailabilityZone: instance?.Placement?.AvailabilityZone,
    State: state,
    VpcId: instance?.VpcId,
  });
}
// Tenancy is left out: it replaces only on some changes and is planned separately.
export const INSTANCE_CREATE_ONLY_SENT = [
  'CpuOptions',
  'HibernationOptions',
  'PlacementGroupName',
  'PrivateIpAddress',
  'Ipv6AddressCount',
  'Ipv6Addresses',
  'LaunchTemplate',
  'LicenseSpecifications',
  'EnclaveOptions',
  'HostResourceGroupArn',
  'AvailabilityZoneId',
  'NetworkInterfaces',
];

export const INSTANCE_STOPPED_MEMBERS = ['Affinity', 'HostId', 'KernelId', 'RamdiskId'] as const;

/**
 * Create and update must refuse the same values, so a rollback replay never meets a record its
 * update refuses.
 */
export function instanceIdMemberRefusal(
  properties: Record<string, unknown>,
  key: string,
  resourceType: string
): string | undefined {
  return (
    configStringRefusal(properties, key, '', resourceType) ??
    (properties[key] === '' ? `${resourceType}.${key} must not be empty` : undefined)
  );
}

// cfn-verdict: ec2-instance-placement-az-and-id (dated in scripts/cfn-verdicts.ts, #8006)
export function instanceZoneNameAndIdRefusal(
  properties: Record<string, unknown>,
  resourceType: string
): string | undefined {
  return properties['AvailabilityZone'] != null && properties['AvailabilityZoneId'] != null
    ? `${resourceType} declares both AvailabilityZone and AvailabilityZoneId; EC2 and CloudFormation accept only one of them. Keep one and remove the other`
    : undefined;
}

export function sameInstanceCreateOnlySent(key: string, a: unknown, b: unknown): boolean {
  if (key === 'NetworkInterfaces') {
    return isDeepStrictEqual(foldNetworkInterfacesSent(a), foldNetworkInterfacesSent(b));
  }
  if (key !== 'EnclaveOptions') return sameCreateOnlySent(key, a, b);
  const fold = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const block = v as Record<string, unknown>;
    return { ...block, Enabled: coerceCfnBoolean(block['Enabled']) ?? block['Enabled'] };
  };
  return sameCreateOnlySent(key, fold(a), fold(b));
}

export function enclaveOptionsRequest(value: unknown): { Enabled?: boolean } | undefined {
  if (value === undefined || value === null) return undefined;
  const enabled = coerceCfnBoolean((value as Record<string, unknown>)['Enabled']);
  return enabled === undefined ? {} : { Enabled: enabled };
}

export function enclaveOptionsRefusal(value: unknown, resourceType: string): string | undefined {
  return configBooleanRefusal(value, 'Enabled', `${resourceType} EnclaveOptions`);
}

export function instanceLicenseSpecificationsRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    // Report the shape only, never the value: it may be a resolved secret.
    const shape = typeof value === 'object' ? 'an object' : `a ${typeof value}`;
    return `${resourceType}.LicenseSpecifications must be a list of { LicenseConfigurationArn } entries (got ${shape})`;
  }
  for (const [i, item] of (value as unknown[]).entries()) {
    const path = `${resourceType}.LicenseSpecifications[${i}]`;
    const refusal =
      item === undefined || item === null
        ? `${path} must be an object (got ${item === null ? 'null' : 'undefined'})`
        : configStringRefusal(item, 'LicenseConfigurationArn', '', path);
    if (refusal !== undefined) return refusal;
    const arn = (item as Record<string, unknown>)['LicenseConfigurationArn'];
    if (typeof arn !== 'string' || arn === '') return `${path}.LicenseConfigurationArn is required`;
  }
  return undefined;
}

export function licenseSpecificationsRequest(
  value: unknown
): Array<{ LicenseConfigurationArn: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((v) => ({
    LicenseConfigurationArn: (v as Record<string, unknown>)['LicenseConfigurationArn'] as string,
  }));
}

export interface InstanceSsmAssociation {
  DocumentName: string;
  Parameters: Record<string, string[]>;
  parameterKeys: string[];
  declaresParameters: boolean;
}

/**
 * Runs on rollback replays too: a list read as empty would delete the association. Never put a
 * parameter value in a message.
 */
export function instanceSsmAssociationsRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const shapeOf = (v: unknown): string =>
    v === null
      ? 'null'
      : Array.isArray(v)
        ? 'a list'
        : typeof v === 'object'
          ? 'an object'
          : `a ${typeof v}`;
  if (!Array.isArray(value)) {
    return `${resourceType}.SsmAssociations must be a list of { DocumentName, AssociationParameters } entries (got ${shapeOf(value)})`;
  }
  for (const [i, item] of (value as unknown[]).entries()) {
    const path = `${resourceType}.SsmAssociations[${i}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return `${path} must be an object (got ${item === undefined ? 'undefined' : shapeOf(item)})`;
    }
    const entry = item as Record<string, unknown>;
    const name = entry['DocumentName'];
    if (typeof name !== 'string' || name === '') {
      return name === undefined || name === ''
        ? `${path}.DocumentName is required`
        : `${path}.DocumentName must be a string (got ${shapeOf(name)})`;
    }
    const params = entry['AssociationParameters'];
    if (params === undefined || params === null) continue;
    if (!Array.isArray(params)) {
      return `${path}.AssociationParameters must be a list of { Key, Value } entries (got ${shapeOf(params)})`;
    }
    const seen = new Set<string>();
    for (const [j, param] of (params as unknown[]).entries()) {
      const ppath = `${path}.AssociationParameters[${j}]`;
      if (param === null || typeof param !== 'object' || Array.isArray(param)) {
        return `${ppath} must be an object (got ${param === undefined ? 'undefined' : shapeOf(param)})`;
      }
      const key = (param as Record<string, unknown>)['Key'];
      if (typeof key !== 'string' || key === '') return `${ppath}.Key is required`;
      if (seen.has(key)) return `${ppath} declares the Key ${key} a second time`;
      seen.add(key);
      const values = (param as Record<string, unknown>)['Value'];
      if (!Array.isArray(values)) {
        return `${ppath}.Value must be a list of strings (got ${values === undefined ? 'undefined' : shapeOf(values)})`;
      }
      for (const [k, v] of (values as unknown[]).entries()) {
        if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) {
          return `${ppath}.Value[${k}] must be a string (got ${v === undefined ? 'undefined' : shapeOf(v)})`;
        }
      }
    }
  }
  return undefined;
}

export function instanceSsmAssociationEntries(value: unknown): InstanceSsmAssociation[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => {
    const entry = v as Record<string, unknown>;
    const params = Array.isArray(entry['AssociationParameters'])
      ? (entry['AssociationParameters'] as Array<Record<string, unknown>>)
      : [];
    const Parameters: Record<string, string[]> = {};
    for (const p of params) {
      Parameters[p['Key'] as string] = (p['Value'] as unknown[]).map((x) => String(x));
    }
    return {
      DocumentName: entry['DocumentName'] as string,
      Parameters,
      parameterKeys: params.map((p) => p['Key'] as string),
      declaresParameters: Array.isArray(entry['AssociationParameters']),
    };
  });
}

export function ssmDocumentName(nameOrArn: string): string {
  return nameOrArn.startsWith('arn:') ? nameOrArn.slice(nameOrArn.lastIndexOf('/') + 1) : nameOrArn;
}

/**
 * SSM refuses own-account and AWS documents by ARN and needs shared ones by ARN, so an ARN never
 * matches a bare name.
 */
export function sameSsmDocument(a: string, b: string): boolean {
  return a === b;
}

export function sameSsmAssociations(a: unknown, b: unknown, resourceType: string): boolean {
  if (
    instanceSsmAssociationsRefusal(a, resourceType) !== undefined ||
    instanceSsmAssociationsRefusal(b, resourceType) !== undefined
  ) {
    return false;
  }
  const left = instanceSsmAssociationEntries(a);
  const right = instanceSsmAssociationEntries(b);
  if (left.length !== right.length) return false;
  return left.every((l, i) => {
    const r = right[i]!;
    if (!sameSsmDocument(l.DocumentName, r.DocumentName)) return false;
    const lk = Object.keys(l.Parameters).sort();
    const rk = Object.keys(r.Parameters).sort();
    return (
      lk.length === rk.length &&
      lk.every((k, j) => k === rk[j] && sameOrderedStrings(l.Parameters[k]!, r.Parameters[k]!))
    );
  });
}

function sameOrderedStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function staleSsmAssociationRemedy(
  instanceId: string,
  region: string | undefined,
  maskSecrets?: (text: string) => string
): string {
  const aws = pasteableAwsCommand(maskSecrets);
  // Never the default region: another region lists no association, which reads as nothing stale.
  const regionArg = region === undefined ? undefined : aws`--region ${region}`;
  const list =
    regionArg === undefined
      ? aws`aws ssm list-associations --association-filter-list key=InstanceId,value=${instanceId} --region <the stack's region>`
      : aws`aws ssm list-associations --association-filter-list key=InstanceId,value=${instanceId} ${regionArg}`;
  const del =
    regionArg === undefined
      ? aws`aws ssm delete-association --association-id <id> --region <the stack's region>`
      : aws`aws ssm delete-association --association-id <id> ${regionArg}`;
  return `List its associations with: ${list.render()} and delete a stale one with: ${del.render()}`;
}

// cfn-verdict: ec2-instance-ssm-associations (dated in scripts/cfn-verdicts.ts, #8006)
export function ssmAssociationsAwsRefusal(
  properties: Record<string, unknown>,
  resourceType: string
): string | undefined {
  const entries = instanceSsmAssociationEntries(properties['SsmAssociations']);
  if (entries.length > 1) {
    return `${resourceType}.SsmAssociations declares ${entries.length} documents, and an instance takes at most one ("Currently, multiple documents cannot be associated with one instance", which CloudFormation refuses too). Declare a single entry`;
  }
  const profile = properties['IamInstanceProfile'];
  const hasProfile =
    (typeof profile === 'string' && profile.trim() !== '') ||
    (profile !== null && typeof profile === 'object');
  // A LaunchTemplate can carry the instance profile.
  const fromLaunchTemplate = properties['LaunchTemplate'] != null;
  // cfn-verdict: ec2-instance-ssm-associations (dated in scripts/cfn-verdicts.ts, #8006)
  if (entries.length === 1 && !hasProfile && !fromLaunchTemplate) {
    return `${resourceType}.SsmAssociations needs an IamInstanceProfile: Systems Manager associates a document only with an instance that has an IAM role ("Before you can associate a document with the instance, you must associate an IAM role", which CloudFormation refuses too). Declare an IamInstanceProfile`;
  }
  return undefined;
}

export function instanceLaunchTemplateRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const path = `${resourceType}.LaunchTemplate`;
  const refusal =
    configStringRefusal(value, 'LaunchTemplateId', '', path) ??
    configStringRefusal(value, 'LaunchTemplateName', '', path) ??
    configStringRefusal(value, 'Version', '', path, { coerceNumber: true });
  if (refusal !== undefined) return refusal;
  const block = value as Record<string, unknown>;
  const named = (key: string): boolean => typeof block[key] === 'string' && block[key] !== '';
  if (!named('LaunchTemplateId') && !named('LaunchTemplateName')) {
    return `${path} must name a LaunchTemplateId or a LaunchTemplateName`;
  }
  return undefined;
}

export function launchTemplateRequest(value: unknown): LaunchTemplateSpecification | undefined {
  if (value === undefined || value === null) return undefined;
  const block = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const v = block[key];
    if (typeof v === 'number') return String(v);
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const id = text('LaunchTemplateId');
  const name = text('LaunchTemplateName');
  const version = text('Version');
  return {
    ...(id !== undefined && { LaunchTemplateId: id }),
    ...(name !== undefined && { LaunchTemplateName: name }),
    ...(version !== undefined && { Version: version }),
  };
}

export interface InstanceVolume {
  Device: string;
  VolumeId: string;
}

/** Runs on rollback replays too: a list read as empty would detach every volume. */
export function instanceVolumesRefusal(value: unknown, resourceType: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    // Report the shape only, never the value: it may be a resolved secret.
    const shape = typeof value === 'object' ? 'an object' : `a ${typeof value}`;
    return `${resourceType}.Volumes must be a list of { Device, VolumeId } entries (got ${shape})`;
  }
  for (const [i, item] of (value as unknown[]).entries()) {
    const path = `${resourceType}.Volumes[${i}]`;
    if (item === undefined || item === null) {
      return `${path} must be an object (got ${item === null ? 'null' : 'undefined'})`;
    }
    for (const key of ['Device', 'VolumeId']) {
      const refusal = configStringRefusal(item, key, '', path);
      if (refusal !== undefined) return refusal;
      const member = (item as Record<string, unknown>)[key];
      if (typeof member !== 'string' || member === '') return `${path}.${key} is required`;
    }
  }
  return undefined;
}

export function instanceVolumeEntries(value: unknown): InstanceVolume[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => {
    const entry = v as Record<string, unknown>;
    return { Device: entry['Device'] as string, VolumeId: entry['VolumeId'] as string };
  });
}

export function holdsVolume(list: readonly InstanceVolume[], entry: InstanceVolume): boolean {
  return list.some((v) => v.Device === entry.Device && v.VolumeId === entry.VolumeId);
}

export function instanceIpv6AddressesRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    // Report the shape only, never the value: it may be a resolved secret.
    const shape = typeof value === 'object' ? 'an object' : `a ${typeof value}`;
    return `${resourceType}.Ipv6Addresses must be a list of { Ipv6Address } entries (got ${shape})`;
  }
  for (const [i, item] of (value as unknown[]).entries()) {
    const path = `${resourceType}.Ipv6Addresses[${i}]`;
    const refusal =
      item === undefined || item === null
        ? `${path} must be an object (got ${item === null ? 'null' : 'undefined'})`
        : configStringRefusal(item, 'Ipv6Address', '', path);
    if (refusal !== undefined) return refusal;
    const address = (item as Record<string, unknown>)['Ipv6Address'];
    if (typeof address !== 'string' || address === '') {
      return `${path}.Ipv6Address is required (the address to assign)`;
    }
  }
  return undefined;
}

export function privateDnsNameOptionsRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  const path = `${resourceType}.PrivateDnsNameOptions`;
  // A blank HostnameType would be dropped from the request and silently take the subnet's default.
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['HostnameType'] === ''
  ) {
    return `${path}.HostnameType must not be empty`;
  }
  return (
    configStringRefusal(value, 'HostnameType', '', path) ??
    configBooleanRefusal(value, 'EnableResourceNameDnsARecord', path) ??
    configBooleanRefusal(value, 'EnableResourceNameDnsAAAARecord', path)
  );
}

/** The block stays, and the HostnameType it loses is not the `ip-name` AWS resets to. */
export function dropsResourceNameHostname(
  after: unknown,
  before: unknown,
  resourceType: string
): boolean {
  if (after == null || before == null) return false;
  if ([after, before].some((v) => privateDnsNameOptionsRefusal(v, resourceType) !== undefined)) {
    return false;
  }
  const had = privateDnsNameOptionsRequest(before)?.HostnameType;
  return (
    privateDnsNameOptionsRequest(after)?.HostnameType === undefined &&
    had !== undefined &&
    had !== 'ip-name'
  );
}

export function privateDnsNameOptionsRequest(
  value: unknown
): PrivateDnsNameOptionsRequest | undefined {
  if (value === undefined || value === null) return undefined;
  const block = value as Record<string, unknown>;
  const hostnameType = block['HostnameType'];
  const aRecord = coerceCfnBoolean(block['EnableResourceNameDnsARecord']);
  const aaaaRecord = coerceCfnBoolean(block['EnableResourceNameDnsAAAARecord']);
  return {
    ...(typeof hostnameType === 'string' &&
      hostnameType !== '' && { HostnameType: hostnameType as HostnameType }),
    ...(aRecord !== undefined && { EnableResourceNameDnsARecord: aRecord }),
    ...(aaaaRecord !== undefined && { EnableResourceNameDnsAAAARecord: aaaaRecord }),
  };
}
