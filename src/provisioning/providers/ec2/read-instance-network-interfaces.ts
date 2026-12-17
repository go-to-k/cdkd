/**
 * go-to-k/cdkd#8510: an `AWS::EC2::Instance`'s declared `NetworkInterfaces`,
 * read back from `DescribeInstances` in CloudFormation's shape.
 *
 * DescribeInstances reports every attached interface with its attachment
 * (`DeviceIndex`, `DeleteOnTermination`), subnet, groups, description and
 * private addresses (measured, us-east-1, on a launch with an explicit
 * interface block: an out-of-band description, group set, delete-on-termination
 * and secondary-address change each read back). AWS fills members the template
 * leaves out (a description, a secondary address), so each declared entry
 * reads back only the members it declares, paired with the live interface at
 * its `DeviceIndex` (network card 0: the schema has no card index). An
 * interface another construct attached later (an
 * `AWS::EC2::NetworkInterfaceAttachment`) is not this property's and is left
 * out; a declared entry whose interface is gone reads back missing, which is
 * drift.
 *
 * Not read here, and declared drift-unknown in `getDriftUnknownPaths`:
 * - `AssociatePublicIpAddress` / `AssociateCarrierIpAddress`: launch-time
 *   requests (go-to-k/cdkd#1281); the address the request made is reported,
 *   the request is not, and an address attached later reads the same.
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

/** Members of a declared entry this read does not compare (see the module comment). */
export const UNREAD_NETWORK_INTERFACE_MEMBERS = [
  'AssociatePublicIpAddress',
  'AssociateCarrierIpAddress',
] as const;

/**
 * The declared entries' device indexes, in declared order, or `undefined` when
 * the declaration cannot be paired with live interfaces: not a list, an entry
 * that is not an object, a `DeviceIndex` that is no integer, or one declared
 * twice. `getDriftUnknownPaths` then declares the whole property unknown.
 */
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

/** Whether the bag declares `NetworkInterfaces` in a shape the read cannot pair. */
export function networkInterfacesUnpairable(properties: Bag | undefined): boolean {
  return (
    properties?.['NetworkInterfaces'] != null &&
    declaredNetworkInterfaceIndexes(properties) === undefined
  );
}

/** The declared value when it spells `live` (`"0"` for 0, `"true"` for true), else `live`. */
function inDeclaredSpelling(declared: unknown, live: unknown): unknown {
  if (typeof live === 'boolean') return coerceCfnBoolean(declared) === live ? declared : live;
  if (typeof live === 'number') return coerceCfnInteger(declared) === live ? declared : live;
  return live;
}

/** The live interface at `deviceIndex` on network card 0. */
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
 * The live private addresses in CloudFormation's shape, in the declared order.
 * An entry that also declares `SecondaryPrivateIpAddressCount` launched the
 * rest by count, which that member compares, so only the declared addresses
 * are read here; otherwise an address assigned out of band stays in the list.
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

/** An IPv6 address in one spelling for comparison (case, zero compression). */
const ipv6Key = (address: unknown): string | undefined =>
  typeof address === 'string' ? canonicalizeIpv6Cidr(`${address}/128`) : undefined;

/**
 * go-to-k/cdkd#8510: the interface's IPv6 addresses in CloudFormation's
 * `[{ Ipv6Address }]` shape, every live one (an address assigned out of band
 * is drift), in the declared order and spelling. DescribeInstances reports
 * each one under the interface (measured, us-east-1: an assigned and an
 * unassigned address each read back).
 */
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
    // An address that parses on both sides only: a token or mask never does.
    const key = ipv6Key(address);
    const match =
      key === undefined
        ? undefined
        : declaredEntries.map(declaredAddress).find((d) => ipv6Key(d) === key);
    return { Ipv6Address: match ?? address };
  });
}

/**
 * go-to-k/cdkd#8510: an instance's top-level `Ipv6Addresses` /
 * `Ipv6AddressCount`, each only where declared, read from its primary
 * interface (device 0), which is where RunInstances assigns them (measured):
 * the addresses as {@link ipv6Addresses}, the count as their number.
 */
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

/**
 * go-to-k/cdkd#8510: the attachment's ENA Express settings, with the members
 * the declared block names, in their declared spelling. Measured (us-east-1):
 * a c6gn.4xlarge launched with both flags on reports both, and each flag turned
 * off out of band reads back `false`; a t3.nano launched declaring
 * `EnaSrdEnabled: false` reports `{ EnaSrdEnabled: false }`, and one declaring
 * both flags false reports both; an interface
 * launched without the block reports none. A declared member AWS does not
 * report is left out of the read, so it compares as removed.
 */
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

/**
 * Each readable member's live value, by CloudFormation member name; undefined
 * for any other member (no live value to compare).
 */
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

/**
 * `NetworkInterfaces` with each entry's integer and boolean members as
 * RunInstances is sent them (`"0"` as 0, `"true"` as true), so two spellings
 * of one launch compare equal; anything else is returned as it is.
 */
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

/**
 * The declared `NetworkInterfaces` as the live instance holds them, in the
 * declared order, each entry holding the members it declares; `undefined` when
 * the bag declares none or a shape the read cannot pair
 * ({@link declaredNetworkInterfaceIndexes}).
 */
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
      // `liveMember` has no arm for an UNREAD_NETWORK_INTERFACE_MEMBERS one.
      const liveValue = liveMember(ni, member, value, entry);
      if (liveValue !== undefined) read[member] = inDeclaredSpelling(value, liveValue);
    }
    out.push(read);
  });
  return out;
}
