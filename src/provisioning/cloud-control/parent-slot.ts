import { DescribeVpcsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetWebACLForResourceCommand, WAFV2Client } from '@aws-sdk/client-wafv2';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';

/**
 * One-slot-per-parent types: a replacement overwrites the slot, yet the old id still reads. Check
 * the slot before probe or delete.
 */
export interface ParentSlotType {
  readonly parent: string;
  readonly value: string;
  readonly permission: string;
  /**
   * The value's property, when a Cloud Control read of the old id echoes the id instead of what the
   * slot holds; `false` when the read returns the live value.
   */
  readonly echoedProperty: string | false;
  split(physicalId: string): { parent: string; value: string } | undefined;
  read(region: string, parent: string): Promise<string | undefined | typeof PARENT_GONE>;
}

export const PARENT_GONE = Symbol('parent-gone');

function splitPair(
  physicalId: string,
  isParent: (part: string) => boolean
): { parent: string; value: string } | undefined {
  const parts = physicalId.split('|');
  if (parts.length !== 2) return undefined;
  const parent = parts.find(isParent);
  const value = parts.find((p) => p !== parent);
  return parent === undefined || value === undefined || value === ''
    ? undefined
    : { parent, value };
}

const vpcDhcpOptions: ParentSlotType = {
  parent: 'VPC',
  value: 'DHCP options set',
  permission: 'ec2:DescribeVpcs',
  echoedProperty: false,
  split: (physicalId) => splitPair(physicalId, (p) => p.startsWith('vpc-')),
  async read(region, vpcId) {
    const ec2 = new EC2Client({ ...ambientClientDefaults(), region });
    try {
      const out = await ec2.send(new DescribeVpcsCommand({ VpcIds: [vpcId] }));
      const vpc = out.Vpcs?.find((v) => v.VpcId === vpcId);
      if (vpc === undefined) return PARENT_GONE;
      return vpc.DhcpOptionsId ?? 'default';
    } catch (error) {
      if ((error as { name?: string })?.name === 'InvalidVpcID.NotFound') return PARENT_GONE;
      throw error;
    } finally {
      ec2.destroy();
    }
  },
};

const wafv2WebAclAssociation: ParentSlotType = {
  parent: 'resource',
  value: 'web ACL',
  permission: 'wafv2:GetWebACLForResource',
  echoedProperty: 'WebACLArn',
  split: (physicalId) => splitPair(physicalId, (p) => !/:wafv2:[^|]*\/webacl\//.test(p)),
  async read(region, resourceArn) {
    const waf = new WAFV2Client({ ...ambientClientDefaults(), region });
    try {
      const out = await waf.send(new GetWebACLForResourceCommand({ ResourceArn: resourceArn }));
      return out.WebACL?.ARN;
    } catch (error) {
      if ((error as { name?: string })?.name === 'WAFNonexistentItemException') return PARENT_GONE;
      throw error;
    } finally {
      waf.destroy();
    }
  },
};

export const PARENT_SLOT_TYPES: Readonly<Record<string, ParentSlotType>> = {
  'AWS::EC2::VPCDHCPOptionsAssociation': vpcDhcpOptions,
  'AWS::WAFv2::WebACLAssociation': wafv2WebAclAssociation,
};

export type ParentSlotVerdict =
  | { readonly kind: 'holds' }
  | { readonly kind: 'moved'; readonly slot: ParentSlotType }
  | { readonly kind: 'parent-gone' };

export async function readParentSlot(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  region: () => Promise<string | undefined>,
  debug: (message: string) => void = () => undefined
): Promise<ParentSlotVerdict | undefined> {
  if (!Object.hasOwn(PARENT_SLOT_TYPES, resourceType)) return undefined;
  const slot = PARENT_SLOT_TYPES[resourceType]!;
  const key = slot.split(physicalId);
  if (key === undefined) return undefined;
  let current: string | undefined | typeof PARENT_GONE;
  try {
    const at = await region();
    if (at === undefined || at === '') throw new Error('the Cloud Control client names no region');
    current = await slot.read(at, key.parent);
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const failure = describeAwsFailure(error);
    debug(
      safeMsg`${logicalId}: reading its ${slot.parent}'s ${slot.value} failed: ${failure.detail}`
    );
    throw new ProvisioningError(
      safeMsg`${logicalId} (${resourceType}): cdkd could not read which ${slot.value} its ${slot.parent} is on ` +
        `(${slot.permission}), so it was left as it is: ${failure.summary}. ` +
        `Grant ${slot.permission} and run the command again.`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
  }
  if (current === PARENT_GONE) return { kind: 'parent-gone' };
  return current === key.value ? { kind: 'holds' } : { kind: 'moved', slot };
}

/**
 * The model with the slot's live value, or `undefined` when the slot is empty or its parent gone.
 * An unread slot goes to `notRead`, never into the model as a match.
 */
export async function withLiveSlotValue(
  resourceType: string,
  physicalId: string,
  model: Record<string, unknown>,
  region: () => Promise<string | undefined>,
  notRead: (property: string, permission: string, error: unknown) => void
): Promise<Record<string, unknown> | undefined> {
  if (!Object.hasOwn(PARENT_SLOT_TYPES, resourceType)) return model;
  const slot = PARENT_SLOT_TYPES[resourceType]!;
  if (slot.echoedProperty === false) return model;
  const property = slot.echoedProperty;
  try {
    const key = slot.split(physicalId);
    if (key === undefined) throw new Error('the physical id does not name the slot');
    const at = await region();
    if (at === undefined || at === '') throw new Error('the Cloud Control client names no region');
    const current = await slot.read(at, key.parent);
    if (current === PARENT_GONE || current === undefined) return undefined;
    return { ...model, [property]: current };
  } catch (error) {
    notRead(property, slot.permission, error);
    return model;
  }
}
