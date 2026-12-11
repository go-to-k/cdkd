import { DescribeVpcsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetWebACLForResourceCommand, WAFV2Client } from '@aws-sdk/client-wafv2';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';

/**
 * go-to-k/cdkd#8076: Cloud Control types whose AWS object is the ONE slot of a
 * parent, keyed by an identifier that also names the value in it. A
 * replacement creates the new record under a NEW identifier that overwrites
 * the same slot, so the old record's identifier names a value the slot no
 * longer holds, yet Cloud Control still answers a read of it (both types,
 * measured). So for these types the record exists only while the slot holds
 * its value:
 *
 * - the rollback's survivor probe reports an old record whose slot moved on
 *   as gone (`CloudControlProvider.parentSlotMoved`), so it is re-created,
 *   which writes its value back, instead of re-adopted with the slot left on
 *   the new value (then emptied by the new record's delete);
 * - the delete leaves a slot holding another value, for a type whose handler
 *   does not check it itself (`deleteChecksSlot`): the VPC DHCP association's
 *   delete puts the VPC on `default` whatever it is on (measured).
 *
 * Only these types pay the extra read; every other type sends nothing more.
 * `scripts/held-key-creates.ts` classifies the population: every
 * `overwrites-slot` row there needs an entry here, and the reverse.
 */
export interface ParentSlotType {
  /** The parent, in a log line ("VPC"). */
  readonly parent: string;
  /** What the slot holds, in a log line ("DHCP options set"). */
  readonly value: string;
  /** The IAM action the slot read needs. */
  readonly permission: string;
  /** Whether the Cloud Control delete already refuses a slot holding another value (measured). */
  readonly deleteChecksSlot: boolean;
  /** The parent id and the value this record puts in the slot, from its identifier. */
  split(physicalId: string): { parent: string; value: string } | undefined;
  /** What the parent's slot holds now (`undefined`: nothing); `PARENT_GONE` when the parent is gone. */
  read(region: string, parent: string): Promise<string | undefined | typeof PARENT_GONE>;
}

export const PARENT_GONE = Symbol('parent-gone');

/** The two `|`-joined parts of an identifier, the parent being the one `isParent` picks. */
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
  // Measured (#8076): the delete of `<old options>|<vpc>` puts the VPC on
  // `default` while it is on the new options set.
  deleteChecksSlot: false,
  split: (physicalId) => splitPair(physicalId, (p) => p.startsWith('vpc-')),
  async read(region, vpcId) {
    const ec2 = new EC2Client({ ...ambientClientDefaults(), region });
    try {
      const out = await ec2.send(new DescribeVpcsCommand({ VpcIds: [vpcId] }));
      const vpc = out.Vpcs?.find((v) => v.VpcId === vpcId);
      if (vpc === undefined) return PARENT_GONE;
      // A VPC on no options set reports `default`.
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
  // Measured (#8076): the delete of `<resource>|<old web ACL>` answers
  // NotFound ("doesn't match the one from request, disassociate will not be
  // called") while the resource is on another web ACL.
  deleteChecksSlot: true,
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

/** Whether the slot holds this record's value. */
export type ParentSlotVerdict =
  | { readonly kind: 'holds' }
  | { readonly kind: 'moved'; readonly slot: ParentSlotType }
  | { readonly kind: 'parent-gone' };

/**
 * Read the parent slot `physicalId` names, in the Cloud Control client's
 * region (`region`). `undefined` for a type outside {@link PARENT_SLOT_TYPES}
 * (no call is sent), for a delete the type's handler already checks
 * (`forDelete`), and for an identifier that names no parent (the caller keeps
 * its pre-#8076 behaviour). A failed read throws, naming the type, the
 * permission and the cause: a slot it could not read is left as it is.
 */
export async function readParentSlot(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  region: () => Promise<string | undefined>,
  forDelete = false
): Promise<ParentSlotVerdict | undefined> {
  const slot = PARENT_SLOT_TYPES[resourceType];
  if (slot === undefined || (forDelete && slot.deleteChecksSlot)) return undefined;
  const key = slot.split(physicalId);
  if (key === undefined) return undefined;
  let current: string | undefined | typeof PARENT_GONE;
  try {
    const at = await region();
    if (at === undefined || at === '') throw new Error('the Cloud Control client names no region');
    current = await slot.read(at, key.parent);
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    // The logical id only: the identifier is not needed to name the cause.
    throw new ProvisioningError(
      safeMsg`${logicalId} (${resourceType}): cdkd could not read which ${slot.value} its ${slot.parent} is on ` +
        `(${slot.permission}), so it was left as it is: ${describeAwsFailure(error).summary}. ` +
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
