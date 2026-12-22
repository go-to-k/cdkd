import { type NatGatewayAddress, type NatGateway } from '@aws-sdk/client-ec2';
import { definedAttributes } from '../../attribute-map.js';

export const NAT_GATEWAY_NOT_FOUND_NAMES: ReadonlySet<string> = new Set(['NatGatewayNotFound']);

export interface NatZoneAddressEntry {
  availabilityZone?: string;
  availabilityZoneId?: string;
  allocationIds: string[];
}

export type NatZoneAddressRead =
  | { kind: 'absent' }
  | { kind: 'usable'; entries: NatZoneAddressEntry[] }
  | { kind: 'unusable'; reason: string };

/**
 * Never read an unusable value as empty: an empty desired set releases every address the gateway
 * holds.
 */
export function readNatZoneAddresses(raw: unknown): NatZoneAddressRead {
  if (raw === undefined || raw === null) return { kind: 'absent' };
  const unusable = (reason: string): NatZoneAddressRead => ({ kind: 'unusable', reason });
  if (!Array.isArray(raw)) return unusable('is not a list');
  if (raw.length === 0) return unusable('is an empty list');
  const entries: NatZoneAddressEntry[] = [];
  const seen = new Set<string>();
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return unusable(`entry ${index} is not an object`);
    }
    const record = item as Record<string, unknown>;
    const zone = record['AvailabilityZone'];
    const zoneId = record['AvailabilityZoneId'];
    if (zone !== undefined && (typeof zone !== 'string' || zone === '')) {
      return unusable(`entry ${index}'s AvailabilityZone is not a zone name`);
    }
    if (zoneId !== undefined && (typeof zoneId !== 'string' || zoneId === '')) {
      return unusable(`entry ${index}'s AvailabilityZoneId is not a zone id`);
    }
    if (zone === undefined && zoneId === undefined) {
      return unusable(`entry ${index} names neither AvailabilityZone nor AvailabilityZoneId`);
    }
    const ids = record['AllocationIds'];
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.some((id) => typeof id !== 'string' || id === '')
    ) {
      return unusable(`entry ${index}'s AllocationIds is not a non-empty list of allocation ids`);
    }
    for (const id of ids as string[]) {
      if (seen.has(id)) return unusable(`declares allocation id ${id} more than once`);
      seen.add(id);
    }
    entries.push({
      ...(zone !== undefined && { availabilityZone: zone }),
      ...(zoneId !== undefined && { availabilityZoneId: zoneId }),
      allocationIds: [...(ids as string[])],
    });
  }
  return { kind: 'usable', entries };
}

export function natGatewayAttributes(gateway: NatGateway): Record<string, unknown> {
  const addresses = gateway.NatGatewayAddresses ?? [];
  const primary = addresses.find((a) => a.IsPrimary === true) ?? addresses[0];
  return definedAttributes({
    NatGatewayId: gateway.NatGatewayId,
    EniId: gateway.AvailabilityMode === 'regional' ? undefined : primary?.NetworkInterfaceId,
    RouteTableId: gateway.RouteTableId,
    AutoProvisionZones: gateway.AutoProvisionZones,
    AutoScalingIps: gateway.AutoScalingIps,
  });
}

export const NAT_ADDRESS_SETTLE_POLLS = 90;
export const NAT_ADDRESS_SETTLE_DELAY_MS = 10_000;
export const NAT_ADDRESS_UNLISTED_POLLS = 6;

function natAddressInZone(address: NatGatewayAddress, entry: NatZoneAddressEntry): boolean {
  return (
    (entry.availabilityZone !== undefined && address.AvailabilityZone === entry.availabilityZone) ||
    (entry.availabilityZoneId !== undefined &&
      address.AvailabilityZoneId === entry.availabilityZoneId)
  );
}

export function natAddressHeld(address: NatGatewayAddress): boolean {
  return (
    typeof address.AllocationId === 'string' &&
    address.Status !== 'disassociating' &&
    address.Status !== 'failed'
  );
}

export interface NatZoneAddressPlan {
  associate: NatZoneAddressEntry[];
  disassociate: { allocationId: string; associationId: string | undefined }[];
  moved: string[];
  awaitingRelease: string[];
  /** AWS refuses a release leaving no associated address; one still associating does not count. */
  keptSettled: boolean;
}

export function planNatZoneAddressUpdate(
  desired: NatZoneAddressEntry[],
  live: NatGatewayAddress[]
): NatZoneAddressPlan {
  const held = live.filter(natAddressHeld);
  const associate: NatZoneAddressEntry[] = [];
  const moved: string[] = [];
  const awaitingRelease: string[] = [];
  const wanted = new Set<string>();
  for (const entry of desired) {
    const missing: string[] = [];
    for (const allocationId of entry.allocationIds) {
      wanted.add(allocationId);
      const holder = held.find((a) => a.AllocationId === allocationId);
      if (holder === undefined) {
        missing.push(allocationId);
        if (live.some((a) => a.AllocationId === allocationId && a.Status === 'disassociating')) {
          awaitingRelease.push(allocationId);
        }
      } else if (!natAddressInZone(holder, entry)) moved.push(allocationId);
    }
    if (missing.length > 0) associate.push({ ...entry, allocationIds: missing });
  }
  const disassociate = held
    .filter((a) => !wanted.has(a.AllocationId!))
    .map((a) => ({ allocationId: a.AllocationId!, associationId: a.AssociationId }));
  const keptSettled = held.some((a) => wanted.has(a.AllocationId!) && a.Status === 'succeeded');
  return { associate, disassociate, moved, awaitingRelease, keptSettled };
}

export function readbackNatZoneAddresses(
  live: NatGatewayAddress[],
  recorded: NatZoneAddressEntry[]
): Record<string, unknown>[] {
  const held = live
    .filter(natAddressHeld)
    .filter((a) => a.AvailabilityZone !== undefined || a.AvailabilityZoneId !== undefined);
  const out: Record<string, unknown>[] = [];
  const emit = (entry: NatZoneAddressEntry, addresses: NatGatewayAddress[]): void => {
    if (addresses.length === 0) return;
    const ids = addresses.map((a) => a.AllocationId!);
    const ordered = [
      ...entry.allocationIds.filter((id) => ids.includes(id)),
      ...ids.filter((id) => !entry.allocationIds.includes(id)),
    ];
    out.push({
      ...(entry.availabilityZone !== undefined && { AvailabilityZone: entry.availabilityZone }),
      ...(entry.availabilityZoneId !== undefined && {
        AvailabilityZoneId: entry.availabilityZoneId,
      }),
      AllocationIds: ordered,
    });
  };
  let rest = held;
  for (const entry of recorded) {
    emit(
      entry,
      rest.filter((a) => natAddressInZone(a, entry))
    );
    rest = rest.filter((a) => !natAddressInZone(a, entry));
  }
  const zones = [...new Set(rest.map((a) => a.AvailabilityZone ?? a.AvailabilityZoneId ?? ''))];
  for (const zone of zones) {
    const inZone = rest.filter((a) => (a.AvailabilityZone ?? a.AvailabilityZoneId ?? '') === zone);
    const first = inZone[0]!;
    emit(
      first.AvailabilityZone !== undefined
        ? { availabilityZone: first.AvailabilityZone, allocationIds: [] }
        : { availabilityZoneId: first.AvailabilityZoneId!, allocationIds: [] },
      inZone
    );
  }
  return out;
}
