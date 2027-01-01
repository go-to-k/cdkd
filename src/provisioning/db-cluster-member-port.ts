import { isReadableBag, type ResourceState } from '../types/state.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';

type Bag = Readonly<Record<string, unknown>>;

/** A DB instance type to the type of the cluster it can be a member of. */
export const CLUSTER_OF: Readonly<Record<string, string>> = {
  'AWS::RDS::DBInstance': 'AWS::RDS::DBCluster',
  'AWS::Neptune::DBInstance': 'AWS::Neptune::DBCluster',
  'AWS::DocDB::DBInstance': 'AWS::DocDB::DBCluster',
};

interface PortOwner {
  readonly clusterType: string;
  /** The property of the member that names its cluster. */
  readonly namedBy: string;
  readonly attributes: readonly string[];
}

/** Types whose recorded port is their cluster's: only an update of the cluster moves it. */
export const PORT_OWNERS: Readonly<Record<string, PortOwner>> = {
  ...Object.fromEntries(
    Object.entries(CLUSTER_OF).map(([type, clusterType]) => [
      type,
      {
        clusterType,
        namedBy: 'DBClusterIdentifier',
        attributes:
          type === 'AWS::RDS::DBInstance'
            ? ['Endpoint.Port', 'Endpoint']
            : ['Port', 'Endpoint.Port'],
      },
    ])
  ),
  'AWS::Redshift::EndpointAccess': {
    clusterType: 'AWS::Redshift::Cluster',
    namedBy: 'ClusterIdentifier',
    attributes: ['Port'],
  },
};

const ownerOf = (resourceType: unknown): PortOwner | undefined =>
  typeof resourceType === 'string' && hasOwnKey(PORT_OWNERS, resourceType)
    ? PORT_OWNERS[resourceType]
    : undefined;

/** `Endpoint` is an object only on a record Cloud Control wrote. */
const PORT_PATHS: readonly (readonly string[])[] = [
  ['Endpoint.Port'],
  ['Port'],
  ['Endpoint', 'Port'],
];

const isRecordBag = (value: unknown): value is Bag =>
  value !== null && value !== undefined && isReadableBag(value);

const bagOf = (value: unknown): Bag => (isReadableBag(value) ? (value ?? {}) : {}) as Bag;

/** Undefined for a masked or unresolved value too: neither can be compared or passed on. */
function portText(value: unknown): string | undefined {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^\d+$/.test(text) ? text : undefined;
}

function portAt(attributes: Bag, path: readonly string[]): unknown {
  return path.length === 1
    ? ownValue(attributes, path[0]!)
    : ownValue(bagOf(ownValue(attributes, path[0]!)), path[1]!);
}

function recordedPort(record: ResourceState): string | undefined {
  const attributes = bagOf(record.attributes);
  return PORT_PATHS.map((path) => portText(portAt(attributes, path))).find(
    (port) => port !== undefined
  );
}

type Records = Readonly<Record<string, ResourceState>>;

const isRecord = (value: unknown): value is ResourceState =>
  value !== null && value !== undefined && isReadableBag(value);

/** The live membership where a read recorded it: a restore ignores a declared cluster. */
function clusterIdOf(record: ResourceState, owner: PortOwner): string | undefined {
  const id = ownValue(bagOf(record.observedProperties ?? record.properties), owner.namedBy);
  return typeof id === 'string' && id !== '' ? id.toLowerCase() : undefined;
}

function isMemberOf(member: ResourceState, clusterId: string, cluster: ResourceState): boolean {
  const owner = ownerOf(member.resourceType);
  return (
    owner !== undefined &&
    cluster.resourceType === owner.clusterType &&
    typeof cluster.physicalId === 'string' &&
    clusterIdOf(member, owner) === cluster.physicalId.toLowerCase() &&
    // A declared owner account can hold another cluster of the same name.
    (ownValue(bagOf(member.properties), 'ResourceOwner') === undefined ||
      member.dependencies?.includes(clusterId) === true)
  );
}

function recordedClusterOf(member: ResourceState, resources: Records): ResourceState | undefined {
  return Object.entries(resources).find(
    ([id, record]) => isRecord(record) && isMemberOf(member, id, record)
  )?.[1];
}

export function memberPortAttributes(resourceType: unknown): readonly string[] {
  return ownerOf(resourceType)?.attributes ?? [];
}

/** Whether the member's cluster is in no record here, so nothing here shows its port moving. */
function clusterIsElsewhere(member: ResourceState, resources: Records): boolean {
  const owner = ownerOf(member.resourceType);
  return (
    owner !== undefined &&
    clusterIdOf(member, owner) !== undefined &&
    recordedClusterOf(member, resources) === undefined
  );
}

/**
 * Whether the recorded port of a cluster's member may be an old one: a port change of the cluster
 * moves it with no update of the member.
 */
export function memberPortMayBeOld(member: ResourceState, resources: Records): boolean {
  if (ownerOf(member.resourceType) === undefined) return false;
  const own = recordedPort(member);
  if (own === undefined) return false;
  if (clusterIsElsewhere(member, resources)) return true;
  const cluster = recordedClusterOf(member, resources);
  return cluster !== undefined && recordedPort(cluster) !== own;
}

/** The port the member's cluster records, for when AWS cannot be read. */
export function portOfRecordedCluster(
  member: ResourceState,
  resources: Records
): string | undefined {
  const cluster = recordedClusterOf(member, resources);
  return cluster === undefined ? undefined : recordedPort(cluster);
}

const movedAttributes = new WeakSet<object>();

/** Whether this process moved the record's port: AWS can report the old one for minutes after. */
export const holdsMovedPort = (record: ResourceState): boolean =>
  typeof record.attributes === 'object' &&
  record.attributes !== null &&
  movedAttributes.has(record.attributes);

function withPorts(bag: Bag, port: string): Record<string, unknown> {
  const attributes: Record<string, unknown> = { ...bag };
  for (const path of PORT_PATHS) {
    const held = portAt(attributes, path);
    if (portText(held) === undefined) continue;
    const next = typeof held === 'number' ? Number(port) : port;
    attributes[path[0]!] =
      path.length === 1 ? next : { ...bagOf(attributes[path[0]!]), [path[1]!]: next };
  }
  return attributes;
}

/** What AWS answered for a record, with the port this process moved in place of the old one. */
export function withMovedPort<T extends Bag>(record: ResourceState, answered: T): T {
  const port = holdsMovedPort(record) ? recordedPort(record) : undefined;
  return port === undefined ? answered : (withPorts(answered, port) as T);
}

/**
 * Always a new `attributes` object: an earlier read of AWS is matched to a record by it. Fills the
 * port names an older record lacks.
 */
function withPort(record: ResourceState, port: string): ResourceState {
  const attributes = withPorts(record.attributes ?? {}, port);
  for (const name of memberPortAttributes(record.resourceType)) {
    if (name !== 'Endpoint' && attributes[name] === undefined) attributes[name] = port;
  }
  movedAttributes.add(attributes);
  return { ...record, attributes };
}

/**
 * After a write of a record. A cluster's: the members take the port it moved to. A member's own: a
 * port moved before stays, since the write can have read the old one.
 */
export function followPortMove(
  resources: Record<string, ResourceState>,
  logicalId: string,
  before: ResourceState
): void {
  const written = resources[logicalId];
  if (written === undefined || written.physicalId !== before.physicalId) return;
  const earlier = recordedPort(before);
  if (earlier !== undefined && holdsMovedPort(before)) {
    resources[logicalId] = withPort(written, earlier);
  }
  const port = recordedPort(written);
  if (port === undefined || port === earlier) return;
  for (const [memberId, record] of Object.entries(resources)) {
    if (isRecord(record) && isMemberOf(record, logicalId, written)) {
      resources[memberId] = withPort(record, port);
    }
  }
}

/** The whole `Endpoint` object, or a port, with the port the cluster records. */
export function withClusterPort(held: unknown, port: string): unknown {
  if (typeof held === 'number') return Number(port);
  return isRecordBag(held) ? { ...held, Port: withClusterPort(held['Port'], port) } : port;
}
