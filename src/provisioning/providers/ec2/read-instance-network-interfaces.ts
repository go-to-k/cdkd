/**
 * Read only declared members, paired by DeviceIndex on card 0: AWS fills in members the template
 * omits.
 */
import type {
  Instance,
  InstanceAttachmentEnaSrdSpecification,
  InstanceNetworkInterface,
} from '@aws-sdk/client-ec2';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { inDeclaredOrder } from '../../declared-order.js';
import { canonicalizeIpv6Cidr } from '../../../utils/ipv6-cidr.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Launch-time requests AWS does not report back; an address attached later reads the same. */
export const UNREAD_NETWORK_INTERFACE_MEMBERS = [
  'AssociatePublicIpAddress',
  'AssociateCarrierIpAddress',
] as const;

export function declaredNetworkInterfaceIndexes(properties: Bag | undefined): number[] | undefined {
  const declared = properties?.['NetworkInterfaces'];
  if (!Array.isArray(declared)) return undefined;
  const indexes: number[] = [];
  for (const entry of declared) {
    if (!isBag(entry)) return undefined;
    const index = coerceCfnInteger(entry['DeviceIndex']);
    if (index === undefined || index < 0 || indexes.includes(index)) return undefined;
    indexes.push(index);
  }
  return indexes;
}

export function networkInterfacesUnpairable(properties: Bag | undefined): boolean {
  return (
    properties?.['NetworkInterfaces'] != null &&
    declaredNetworkInterfaceIndexes(properties) === undefined
  );
}

function inDeclaredSpelling(declared: unknown, live: unknown): unknown {
  if (typeof live === 'boolean') return coerceCfnBoolean(declared) === live ? declared : live;
  if (typeof live === 'number') return coerceCfnInteger(declared) === live ? declared : live;
  return live;
}

function interfaceAt(
  interfaces: readonly InstanceNetworkInterface[],
  deviceIndex: number
): InstanceNetworkInterface | undefined {
  return interfaces.find(
    (ni) =>
      ni.Attachment?.DeviceIndex === deviceIndex && (ni.Attachment.NetworkCardIndex ?? 0) === 0
  );
}

/**
 * With SecondaryPrivateIpAddressCount, read only declared addresses: the rest were launched by
 * count.
 */
function privateAddresses(
  ni: InstanceNetworkInterface,
  declared: unknown,
  onlyDeclared: boolean
): Bag[] {
  const live = (ni.PrivateIpAddresses ?? []).flatMap((a) =>
    typeof a.PrivateIpAddress === 'string'
      ? [{ address: a.PrivateIpAddress, primary: a.Primary === true }]
      : []
  );
  const declaredEntries = Array.isArray(declared) ? declared : [];
  const ordered = inDeclaredOrder(
    live,
    (a) => a.address,
    declaredEntries.map((d) => (isBag(d) ? d['PrivateIpAddress'] : undefined))
  );
  const declaredAddresses = new Set(
    declaredEntries.map((d) => (isBag(d) ? d['PrivateIpAddress'] : undefined))
  );
  const kept = onlyDeclared ? ordered.filter((a) => declaredAddresses.has(a.address)) : ordered;
  return kept.map((a) => {
    const match = declaredEntries.find((d) => isBag(d) && d['PrivateIpAddress'] === a.address) as
      | Bag
      | undefined;
    return {
      PrivateIpAddress: a.address,
      Primary: inDeclaredSpelling(match?.['Primary'], a.primary),
    };
  });
}

const ipv6Key = (address: unknown): string | undefined =>
  typeof address === 'string' ? canonicalizeIpv6Cidr(`${address}/128`) : undefined;

function ipv6Addresses(ni: InstanceNetworkInterface | undefined, declared: unknown): Bag[] {
  const declaredEntries = Array.isArray(declared) ? declared : [];
  const declaredAddress = (d: unknown): unknown => (isBag(d) ? d['Ipv6Address'] : undefined);
  const live = (ni?.Ipv6Addresses ?? []).flatMap((a) =>
    typeof a.Ipv6Address === 'string' ? [a.Ipv6Address] : []
  );
  return inDeclaredOrder(
    live,
    ipv6Key,
    declaredEntries.map((d) => ipv6Key(declaredAddress(d)))
  ).map((address) => {
    const key = ipv6Key(address);
    const match =
      key === undefined
        ? undefined
        : declaredEntries.map(declaredAddress).find((d) => ipv6Key(d) === key);
    return { Ipv6Address: match ?? address };
  });
}

export function readDeclaredInstanceIpv6(instance: Instance, properties: Bag | undefined): Bag {
  const out: Bag = {};
  const primary = interfaceAt(instance.NetworkInterfaces ?? [], 0);
  if (properties?.['Ipv6Addresses'] != null) {
    out['Ipv6Addresses'] = ipv6Addresses(primary, properties['Ipv6Addresses']);
  }
  const count = properties?.['Ipv6AddressCount'];
  if (count != null) {
    out['Ipv6AddressCount'] = inDeclaredSpelling(count, (primary?.Ipv6Addresses ?? []).length);
  }
  return out;
}

function enaSrdSpecification(
  live: InstanceAttachmentEnaSrdSpecification | undefined,
  declared: unknown
): Bag | undefined {
  if (!isBag(declared)) return undefined;
  const out: Bag = {};
  if (declared['EnaSrdEnabled'] != null && live?.EnaSrdEnabled !== undefined) {
    out['EnaSrdEnabled'] = inDeclaredSpelling(declared['EnaSrdEnabled'], live.EnaSrdEnabled);
  }
  const udp = declared['EnaSrdUdpSpecification'];
  if (isBag(udp)) {
    const liveUdp = live?.EnaSrdUdpSpecification?.EnaSrdUdpEnabled;
    out['EnaSrdUdpSpecification'] =
      udp['EnaSrdUdpEnabled'] != null && liveUdp !== undefined
        ? { EnaSrdUdpEnabled: inDeclaredSpelling(udp['EnaSrdUdpEnabled'], liveUdp) }
        : {};
  }
  return out;
}

function liveMember(
  ni: InstanceNetworkInterface,
  member: string,
  declared: unknown,
  entry: Bag
): unknown {
  switch (member) {
    case 'DeviceIndex':
      return ni.Attachment?.DeviceIndex;
    case 'DeleteOnTermination':
      return ni.Attachment?.DeleteOnTermination;
    case 'Description':
      return ni.Description;
    case 'NetworkInterfaceId':
      return ni.NetworkInterfaceId;
    case 'SubnetId':
      return ni.SubnetId;
    case 'PrivateIpAddress':
      return ni.PrivateIpAddress;
    case 'GroupSet':
      return inDeclaredOrder(
        (ni.Groups ?? []).flatMap((g) => (typeof g.GroupId === 'string' ? [g.GroupId] : [])),
        (id) => id,
        Array.isArray(declared) ? declared : undefined
      );
    case 'PrivateIpAddresses':
      return privateAddresses(ni, declared, entry['SecondaryPrivateIpAddressCount'] != null);
    case 'Ipv6Addresses':
      return ipv6Addresses(ni, declared);
    case 'EnaSrdSpecification':
      return enaSrdSpecification(ni.Attachment?.EnaSrdSpecification, declared);
    case 'Ipv6AddressCount':
      return (ni.Ipv6Addresses ?? []).length;
    case 'SecondaryPrivateIpAddressCount':
      return (ni.PrivateIpAddresses ?? []).filter((a) => a.Primary !== true).length;
    default:
      return undefined;
  }
}

const INTEGER_MEMBERS = ['DeviceIndex', 'SecondaryPrivateIpAddressCount', 'Ipv6AddressCount'];
const BOOLEAN_MEMBERS = [
  'DeleteOnTermination',
  'AssociatePublicIpAddress',
  'AssociateCarrierIpAddress',
];

export function foldNetworkInterfacesSent(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (!isBag(entry)) return entry;
    const out: Bag = { ...entry };
    for (const m of INTEGER_MEMBERS) out[m] = coerceCfnInteger(entry[m]) ?? entry[m];
    for (const m of BOOLEAN_MEMBERS) out[m] = coerceCfnBoolean(entry[m]) ?? entry[m];
    const ena = entry['EnaSrdSpecification'];
    if (isBag(ena)) {
      const udp = ena['EnaSrdUdpSpecification'];
      out['EnaSrdSpecification'] = {
        ...ena,
        EnaSrdEnabled: coerceCfnBoolean(ena['EnaSrdEnabled']) ?? ena['EnaSrdEnabled'],
        ...(isBag(udp) && {
          EnaSrdUdpSpecification: {
            ...udp,
            EnaSrdUdpEnabled: coerceCfnBoolean(udp['EnaSrdUdpEnabled']) ?? udp['EnaSrdUdpEnabled'],
          },
        }),
      };
    }
    const addresses = entry['PrivateIpAddresses'];
    if (Array.isArray(addresses)) {
      out['PrivateIpAddresses'] = addresses.map((a) =>
        isBag(a) ? { ...a, Primary: coerceCfnBoolean(a['Primary']) ?? a['Primary'] } : a
      );
    }
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
    return out;
  });
}

export function readDeclaredNetworkInterfaces(
  instance: Instance,
  properties: Bag | undefined
): Bag[] | undefined {
  const indexes = declaredNetworkInterfaceIndexes(properties);
  if (indexes === undefined) return undefined;
  const declared = properties!['NetworkInterfaces'] as Bag[];
  const live = instance.NetworkInterfaces ?? [];
  const out: Bag[] = [];
  declared.forEach((entry, i) => {
    const ni = interfaceAt(live, indexes[i]!);
    if (ni === undefined) return;
    const read: Bag = {};
    for (const [member, value] of Object.entries(entry)) {
      if (value === undefined || value === null) continue;
      const liveValue = liveMember(ni, member, value, entry);
      if (liveValue !== undefined) read[member] = inDeclaredSpelling(value, liveValue);
    }
    out.push(read);
  });
  return out;
}
