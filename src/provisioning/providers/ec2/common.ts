import { isDeepStrictEqual } from 'node:util';
import { describeAwsFailure, type AwsFailureText } from '../../../utils/aws-failure-text.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { type CfnTagEntry } from '../../tag-list.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { type MaskerFn } from '../../masked-retry-logger.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { tagListsMatch } from './sg-support.js';

export function isEc2NotFoundCode(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.endsWith('.NotFound');
}

export function isNamedError(error: unknown, names: ReadonlySet<string>): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && names.has(name);
}
export const EIP_ALLOCATION_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidAllocationID.NotFound',
]);

export const INSTANCE_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidInstanceID.NotFound',
]);
export const LAUNCHED_INSTANCE_VISIBILITY_ATTEMPTS = 8;
export const VPC_NOT_FOUND_NAMES: ReadonlySet<string> = new Set(['InvalidVpcID.NotFound']);
export const IPAM_POOL_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidIpamPoolId.NotFound',
]);
export const SUBNET_NOT_FOUND_NAMES: ReadonlySet<string> = new Set(['InvalidSubnetID.NotFound']);
export const SECURITY_GROUP_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidGroup.NotFound',
]);

export const NAT_GATEWAY_ID_PATTERN = /^nat-[0-9a-f]+$/;
const EIP_ALLOCATION_ID_PATTERN = /^eipalloc-[0-9a-f]+$/;
export const INSTANCE_ID_PATTERN = /^i-[0-9a-f]+$/;
export const VPC_ID_PATTERN = /^vpc-[0-9a-f]+$/;
export const SUBNET_ID_PATTERN = /^subnet-[0-9a-f]+$/;
export const SECURITY_GROUP_ID_PATTERN = /^sg-[0-9a-f]+$/;

export function generatedIdIdentity(pattern: RegExp, physicalId: string): string | undefined {
  return pattern.test(physicalId) ? physicalId : undefined;
}

export function eipAllocationIdentity(physicalId: string): string | undefined {
  const segments = physicalId.split('|');
  const allocationId =
    segments.length === 1 ? segments[0] : segments.length === 2 ? segments[1] : undefined;
  return allocationId !== undefined && EIP_ALLOCATION_ID_PATTERN.test(allocationId)
    ? allocationId
    : undefined;
}

/**
 * These creates take no ClientToken, so a replayed 5xx can duplicate: use getCreateClient, which
 * refuses the SDK's 5xx retry.
 */
export const createVpcLatch = new AmbiguousCreateLatch('ec2:CreateVpc');
export const createSubnetLatch = new AmbiguousCreateLatch('ec2:CreateSubnet');
export const createInternetGatewayLatch = new AmbiguousCreateLatch('ec2:CreateInternetGateway');
export const allocateAddressLatch = new AmbiguousCreateLatch('ec2:AllocateAddress');
export const ec2IdsCreatedByThisProcess = new RecentIdSet();

/**
 * AWS releases a deleted VPC's IPAM allocation late (18+ min); keep the cap under the 30-minute
 * resource deadline.
 */
export const vpcIpamReleaseWait = { pollIntervalMs: 10_000, maxWaitMs: 25 * 60_000 };

export type VpcOrphanMatch = { cidrBlock: string } | { ipamPoolId: string };

export type SubnetOrphanMatch = { cidr: string; family: 'ipv4' | 'ipv6' } | { ipamPoolId: string };

export const VPC_ENCRYPTION_CONTROL_EXCLUSIONS = [
  'InternetGatewayExclusion',
  'EgressOnlyInternetGatewayExclusion',
  'NatGatewayExclusion',
  'VirtualPrivateGatewayExclusion',
  'VpcPeeringExclusion',
  'LambdaExclusion',
  'VpcLatticeExclusion',
  'ElasticFileSystemExclusion',
] as const;

export function replayedRecordNote(context: { replayingState?: boolean } | undefined): string {
  return context?.replayingState === true
    ? ' The value comes from the state record being restored.'
    : '';
}

export const VPC_CREATE_ONLY_SENT = ['Ipv4IpamPoolId', 'Ipv4NetmaskLength', 'VpcEncryptionControl'];

/** The IPAM pool ids have no readback, so update() compares a key only when both sides carry it. */
export const SUBNET_CREATE_ONLY_SENT = [
  'VpcId',
  'CidrBlock',
  'AvailabilityZone',
  'AvailabilityZoneId',
  'Ipv4IpamPoolId',
  'Ipv4NetmaskLength',
  'Ipv6IpamPoolId',
  'Ipv6NetmaskLength',
];

export const IPAM_POOL_ID_PATTERN = /^ipam-pool-[0-9a-z]+$/;

function foldCreateOnlySent(key: string, value: unknown): unknown {
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  if (key === 'Ipv4NetmaskLength' || key === 'Ipv6NetmaskLength') {
    return coerceCfnInteger(value) ?? value;
  }
  if (key === 'CpuOptions') {
    const cpu = asRecord(value);
    if (cpu === undefined) return value;
    return Object.fromEntries(Object.entries(cpu).map(([k, v]) => [k, coerceCfnInteger(v) ?? v]));
  }
  if (key === 'HibernationOptions') {
    const hibernation = asRecord(value);
    if (hibernation === undefined) return value;
    return Object.fromEntries(
      Object.entries(hibernation).map(([k, v]) => [k, coerceCfnBoolean(v) ?? v])
    );
  }
  if (key === 'LaunchTemplate') {
    const template = asRecord(value);
    if (template === undefined || typeof template['Version'] !== 'number') return value;
    return { ...template, Version: String(template['Version']) };
  }
  return value;
}

export function sameCreateOnlySent(key: string, a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(foldCreateOnlySent(key, a), foldCreateOnlySent(key, b));
}

export function resetEc2CreateRetryStateForTests(): void {
  createVpcLatch.resetForTests();
  createSubnetLatch.resetForTests();
  createInternetGatewayLatch.resetForTests();
  allocateAddressLatch.resetForTests();
  ec2IdsCreatedByThisProcess.resetForTests();
}

export const mayBeLostCreate = (
  tags: ReadonlyArray<unknown> | undefined,
  sent: ReadonlyArray<CfnTagEntry>
): boolean =>
  tags === undefined || tags.length === 0 || (sent.length > 0 && tagListsMatch(tags, sent));

export const lostCreateNoun = (
  what: string,
  sent: ReadonlyArray<CfnTagEntry>,
  adjective?: string
): string =>
  sent.length === 0
    ? `${adjective !== undefined ? `${adjective}, ` : ''}untagged ${what}`
    : `${adjective !== undefined ? `${adjective} ` : ''}${what} with no tags or exactly the template's tags`;

export function isCreateTagsDenial(error: unknown): boolean {
  return (
    isNamedError(error, CREATE_TAGS_DENIAL_NAMES) &&
    describeAwsFailure(error).detail.includes('ec2:CreateTags')
  );
}

export const CDKD_NOTES = new WeakMap<Error, string>();

/**
 * Restate "already exists" at top level: the replacement path reads it there, and
 * InvalidGroup.Duplicate matches no collision pattern.
 */
export function redactedEc2FailureText(
  mask: MaskerFn,
  error: unknown,
  failure: AwsFailureText
): string {
  if (!(error instanceof Error)) return mask(failure.summary);
  const collision = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  return `${mask(failure.summary)}${collision}${CDKD_NOTES.get(error) ?? ''}`;
}

export const CREATE_TAGS_DENIAL_NAMES: ReadonlySet<string> = new Set(['UnauthorizedOperation']);

/**
 * After an untagged re-send the ClientToken is bound to it, so a tagged retry mismatches; re-send
 * untagged to get the existing resource.
 */
export const IDEMPOTENT_MISMATCH_NAMES: ReadonlySet<string> = new Set([
  'IdempotentParameterMismatch',
]);

/**
 * EC2 Describe is eventually consistent: retry not-found when reading right after cdkd's own
 * create.
 */
export const OWN_WRITE_READ_ATTEMPTS = 5;
export const OWN_WRITE_READ_DELAY_MS = 500;

export const ORPHAN_LIST_PAGE_SIZE = 1000;
