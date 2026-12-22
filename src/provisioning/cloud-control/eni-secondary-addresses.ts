/**
 * An `AWS::EC2::NetworkInterface` `PrivateIpAddresses` change that Cloud
 * Control reports as SUCCESS without applying (go-to-k/cdkd#7099). Measured in
 * us-east-1 on 2026-11-27: adding or changing a secondary address returned
 * SUCCESS, and DescribeNetworkInterfaces still showed the primary only.
 * CloudFormation applies the same template change in place (UPDATE_COMPLETE,
 * same interface id, the secondary present), so cdkd applies it too, through
 * EC2 `AssignPrivateIpAddresses` / `UnassignPrivateIpAddresses`, once Cloud
 * Control has returned. Measured on the same interface: both calls take effect
 * at once, and Cloud Control's GetResource returns the new list right after.
 *
 * The difference is taken from the LIVE list (unassigning only what the
 * template removed), so a
 * run that failed halfway converges on the next deploy: the caller runs this
 * also when the template changed the list and the live list differs from it,
 * whether or not the live list still equals the previous one. Addresses are
 * assigned before any is unassigned: a refused assignment then leaves the
 * interface as it was, never short of an address it serves. Only an
 * unattached interface was measured. On an attached one at its instance
 * type's address limit, the assignment is expected to refuse a swap before
 * anything changes, but that is unmeasured. `AllowReassignment` stays off,
 * so an address another interface holds is refused, never taken from it.
 * One consequence: moving an address from interface A to interface B in one
 * deploy can be refused, because nothing orders B's assignment after A's
 * unassignment. That fails safe (the refused assignment changes nothing on B,
 * and no address is taken from A). It converges under `--no-rollback` (the
 * next deploy finds A's unassignment done), or when the removal from A and
 * the addition to B go in two deploys. The default rollback reverts A's
 * update, which assigns the address back to A, so the next deploy can repeat
 * the same conflict. What CloudFormation does for such a move is unmeasured.
 *
 * A removed list is normalized to its primary alone (#8040). A desired side that also
 * declares `SecondaryPrivateIpAddressCount` (AWS picks those addresses), lacks
 * exactly one primary entry, or names a different primary (`PrivateIpAddress`
 * is create-only, and EC2 refuses to unassign a primary) is left to the
 * caller's `[cc-silent-noop]` failure.
 */
import { coerceCfnBoolean } from '../config-shape.js';
import { isIPv4 } from 'node:net';
import type { UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskCallerIdentity } from './caller-identity.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export const NETWORK_INTERFACE_TYPE = 'AWS::EC2::NetworkInterface';
export const SECONDARY_ADDRESS_KEY = 'PrivateIpAddresses';

/** The secondary addresses to assign and unassign so `live` matches `desired`. */
export interface SecondaryAddressPlan {
  assign: string[];
  unassign: string[];
}

interface AddressList {
  primary: string;
  secondaries: Set<string>;
}

/** A `PrivateIpAddresses` list's primary and secondaries, or undefined for any other shape. */
function addressList(value: unknown): AddressList | undefined {
  if (!Array.isArray(value)) return undefined;
  const primaries: string[] = [];
  const secondaries = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { PrivateIpAddress: address, Primary: primary } = entry as Record<string, unknown>;
    if (typeof address !== 'string' || address === '') return undefined;
    const isPrimary = coerceCfnBoolean(primary);
    if (isPrimary === true) primaries.push(address);
    else if (isPrimary === false || primary === undefined) {
      secondaries.add(address);
    } else return undefined;
  }
  if (primaries.length !== 1) return undefined;
  const primary = primaries[0]!;
  secondaries.delete(primary);
  return { primary, secondaries };
}

/**
 * Cloud Control accepts a whole-list removal but keeps every secondary.
 * On the private copies used for patch generation, express that removal as
 * the primary alone, so the same live reconciliation handles both shapes.
 * On rollback of that removal the previous list is the primary alone too.
 * Never synthesize a list beside a declared count.
 */
export function normalizeRemovedPrivateAddresses(
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  context?: UpdateContext
): void {
  if (
    desired['SecondaryPrivateIpAddressCount'] !== undefined ||
    previous['SecondaryPrivateIpAddressCount'] !== undefined
  )
    return;
  const key = SECONDARY_ADDRESS_KEY;
  const removing = desired[key] === undefined;
  if (!removing && previous[key] !== undefined) return;
  const declared = addressList(removing ? previous[key] : desired[key]);
  if (!declared) return;
  if (!declared.secondaries.size) {
    // The primary belongs to the interface. A primary-only addition could
    // not have assigned a secondary, so there is nothing to undo.
    if (removing && context?.replayingState) delete previous[key];
    return;
  }
  const primary = { Primary: true, PrivateIpAddress: declared.primary };
  if (!removing) {
    // Re-adding a previously dropped list must assign its secondaries too.
    previous[key] = [primary];
    return;
  }
  if (!context?.replayingState) {
    desired[key] = [primary];
    return;
  }
  const original = addressList(context.restoredObservedProperties?.[key]);
  if (
    !original ||
    original.primary !== declared.primary ||
    [...original.secondaries].some((ip) => !isIPv4(ip))
  ) {
    // Leave the removal for the paired-key pass to preserve the live list.
    return;
  }
  desired[key] = [
    primary,
    ...[...original.secondaries].map((ip) => ({ Primary: false, PrivateIpAddress: ip })),
  ];
}

/** Only validated addresses, never other fields from a read model, enter the record. */
export function livePrivateAddresses(
  live: Readonly<Record<string, unknown>>,
  attempted: Readonly<Record<string, unknown>>
): Array<{ Primary: boolean; PrivateIpAddress: string }> | undefined {
  const list = addressList(live[SECONDARY_ADDRESS_KEY]);
  if (!list || !isIPv4(list.primary) || [...list.secondaries].some((ip) => !isIPv4(ip)))
    return undefined;
  const declared = addressList(attempted[SECONDARY_ADDRESS_KEY]);
  if (!declared || declared.primary !== list.primary) return [];
  const owned = [...list.secondaries].filter((ip) => declared.secondaries.has(ip));
  if (!owned.length) return [];
  return [
    { Primary: true, PrivateIpAddress: list.primary },
    ...owned.map((ip) => ({ Primary: false, PrivateIpAddress: ip })),
  ];
}

/**
 * The plan that makes `live`'s secondary addresses `desired`'s, empty when
 * they already match, or undefined when this fixup does not cover the shape.
 */
export function secondaryAddressPlan(
  desired: Readonly<Record<string, unknown>>,
  live: Readonly<Record<string, unknown>> | undefined,
  previous?: Readonly<Record<string, unknown>>
): SecondaryAddressPlan | undefined {
  if (live === undefined) return undefined;
  if (desired['SecondaryPrivateIpAddressCount'] !== undefined) return undefined;
  const want = addressList(desired[SECONDARY_ADDRESS_KEY]);
  const have = addressList(live[SECONDARY_ADDRESS_KEY]);
  if (want === undefined || have === undefined || want.primary !== have.primary) return undefined;
  // With `previous`, only an address the template REMOVED is unassigned: one
  // added outside cdkd (it may carry an Elastic IP association) is left, as a
  // deploy that does not touch the list leaves it. A `drift --revert` passes
  // the read-back as `previous`, so it still reverts such an address.
  const was = previous === undefined ? undefined : addressList(previous[SECONDARY_ADDRESS_KEY]);
  if (previous !== undefined && was === undefined) return undefined;
  return {
    assign: [...want.secondaries].filter((a) => !have.secondaries.has(a)).sort(),
    unassign: [...have.secondaries]
      .filter((a) => !want.secondaries.has(a) && (was === undefined || was.secondaries.has(a)))
      .sort(),
  };
}

/**
 * The template changed the secondary-address list (`previous` and `desired`
 * differ as sets) and the live list is missing or not yet `desired`'s.
 */
export function secondaryAddressesNeedApplying(
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>,
  live: Readonly<Record<string, unknown>> | undefined
): boolean {
  const changed = secondaryAddressPlan(desired, previous);
  if (changed === undefined || changed.assign.length + changed.unassign.length === 0) return false;
  const plan = secondaryAddressPlan(desired, live, previous);
  return plan === undefined || plan.assign.length + plan.unassign.length > 0;
}

/** The EC2 calls this fixup sends; a seam for tests. */
export interface SecondaryAddressClient {
  assign(networkInterfaceId: string, addresses: string[]): Promise<void>;
  unassign(networkInterfaceId: string, addresses: string[]): Promise<void>;
  destroy(): void;
}

/** An EC2 client in the Cloud Control client's region. */
export async function secondaryAddressClient(
  regionOf: () => Promise<string | undefined>
): Promise<SecondaryAddressClient | undefined> {
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await regionOf())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') return undefined;
  const { EC2Client, AssignPrivateIpAddressesCommand, UnassignPrivateIpAddressesCommand } =
    await import('@aws-sdk/client-ec2');
  const ec2 = new EC2Client({ ...ambientClientDefaults(), region });
  return {
    async assign(id, addresses) {
      await ec2.send(
        new AssignPrivateIpAddressesCommand({
          NetworkInterfaceId: id,
          PrivateIpAddresses: addresses,
          AllowReassignment: false,
        })
      );
    },
    async unassign(id, addresses) {
      await ec2.send(
        new UnassignPrivateIpAddressesCommand({
          NetworkInterfaceId: id,
          PrivateIpAddresses: addresses,
        })
      );
    },
    destroy() {
      ec2.destroy();
    },
  };
}

/**
 * Apply `plan` to the interface. A refused call fails the update, naming the
 * EC2 operation and AWS's reason (caller identity masked).
 */
export async function applySecondaryAddressPlan(
  client: SecondaryAddressClient,
  plan: SecondaryAddressPlan,
  ids: { logicalId: string; physicalId: string }
): Promise<void> {
  const steps: Array<[string, string[], (id: string, a: string[]) => Promise<void>]> = [
    ['AssignPrivateIpAddresses', plan.assign, (id, a) => client.assign(id, a)],
    ['UnassignPrivateIpAddresses', plan.unassign, (id, a) => client.unassign(id, a)],
  ];
  for (const [operation, addresses, send] of steps) {
    if (addresses.length === 0) continue;
    try {
      await send(ids.physicalId, addresses);
    } catch (error) {
      throw new ProvisioningError(
        `Failed to update resource ${ids.logicalId}: Cloud Control did not apply the ${SECONDARY_ADDRESS_KEY} change, and EC2 ${operation} (${addresses.join(', ')}) was refused: ${maskCallerIdentity(describeAwsFailure(error).detail)} (go-to-k/cdkd#7099). The record keeps the previous values.`,
        NETWORK_INTERFACE_TYPE,
        ids.logicalId,
        ids.physicalId,
        error instanceof Error ? error : undefined
      );
    }
  }
}

const READBACK_ATTEMPTS = 3;
const READBACK_DELAY_MS = 1000;

/**
 * Apply an unapplied `PrivateIpAddresses` change through EC2, then re-read the
 * interface. Returns the fresh read model once its secondary addresses are the
 * desired ones, so the caller drops the key from its unapplied list; undefined
 * when this fixup does not cover the shape or the region cannot be resolved,
 * leaving the caller's `[cc-silent-noop]` failure. A refused EC2 call throws,
 * and so does a re-read that still lacks the change EC2 accepted.
 */
export async function applyUnappliedSecondaryAddresses(input: {
  previous: Readonly<Record<string, unknown>>;
  desired: Readonly<Record<string, unknown>>;
  live: Readonly<Record<string, unknown>> | undefined;
  ids: { logicalId: string; physicalId: string };
  regionOf: () => Promise<string | undefined>;
  reread: () => Promise<Record<string, unknown> | undefined>;
  debug: (message: string) => void;
  clientFor?: typeof secondaryAddressClient;
  delayMs?: number;
}): Promise<Record<string, unknown> | undefined> {
  let live = input.live;
  let plan = secondaryAddressPlan(input.desired, live, input.previous);
  // A sparse SUCCESS and failed best-effort read cannot certify that EC2
  // released any addresses. Recover only for a real list delta (#8040).
  if (!plan && secondaryAddressesNeedApplying(input.previous, input.desired, live)) {
    live = await input.reread();
    plan = secondaryAddressPlan(input.desired, live, input.previous);
    if (!plan && !addressList(live?.[SECONDARY_ADDRESS_KEY])) {
      throw new ProvisioningError(
        `Cannot verify PrivateIpAddresses for ${input.ids.logicalId}: Cloud Control GetResource did not return a usable address list. Check the interface and read permissions, then retry the update.`,
        NETWORK_INTERFACE_TYPE,
        input.ids.logicalId,
        input.ids.physicalId
      );
    }
  }
  if (plan === undefined) return undefined;
  if (plan.assign.length === 0 && plan.unassign.length === 0) return { ...live };
  const client = await (input.clientFor ?? secondaryAddressClient)(input.regionOf);
  if (client === undefined) return undefined;
  try {
    await applySecondaryAddressPlan(client, plan, input.ids);
  } finally {
    client.destroy();
  }
  input.debug(
    `${input.ids.logicalId}: applied the ${SECONDARY_ADDRESS_KEY} change Cloud Control left unapplied through EC2 (assigned ${plan.assign.length}, unassigned ${plan.unassign.length}; go-to-k/cdkd#7099)`
  );
  for (let attempt = 1; attempt <= READBACK_ATTEMPTS; attempt++) {
    const fresh = await input.reread();
    const left = secondaryAddressPlan(input.desired, fresh, input.previous);
    if (fresh !== undefined && left?.assign.length === 0 && left.unassign.length === 0) {
      return fresh;
    }
    if (attempt < READBACK_ATTEMPTS) {
      await deadlineSleep(input.delayMs ?? READBACK_DELAY_MS);
    }
  }
  throw new ProvisioningError(
    `Failed to update resource ${input.ids.logicalId}: EC2 accepted the ${SECONDARY_ADDRESS_KEY} change Cloud Control left unapplied, but Cloud Control's read of the interface does not show it yet (go-to-k/cdkd#7099). The record keeps the previous values; the next deploy compares the live addresses again.`,
    NETWORK_INTERFACE_TYPE,
    input.ids.logicalId,
    input.ids.physicalId
  );
}
