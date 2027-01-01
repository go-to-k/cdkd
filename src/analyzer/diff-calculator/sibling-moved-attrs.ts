import { isPublicParameter } from '../../deployment/recreate-target-readers.js';
import { secretEchoOracle, usedParts, visibleMove } from './secret-echo.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type {
  PropertyChange,
  ResourceChange,
  ResourceState,
  StackState,
} from '../../types/state.js';
import type { DiffCalculator } from '../diff-calculator.js';
import { TemplateParser } from '../template-parser.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  type SyntheticCreateOnly,
  markNewValueKnownAfterDeploy,
  raiseSyntheticRow,
  siblingsOf,
} from './shared.js';
import { COMPUTED_READ, getAttRefsForPromotion } from './in-place-promotion.js';

export interface SiblingMover {
  readonly moverType: string;
  readonly paths: readonly string[];
  readonly viaOwnerPath?: string;
  /** The value at `viaOwnerPath` names the mover itself, so `paths` is empty. */
  readonly namedByOwner?: true;
  readonly movingProperties: ReadonlySet<string>;
  readonly applies?: (properties: Readonly<Record<string, unknown>>) => boolean;
  /**
   * The deploy starts a reader only after the mover. Set only where CloudFormation serves the moved
   * value to a reader that declares no dependency; elsewhere it serves the earlier one or fails.
   */
  readonly ordersReaders?: true;
}

const IPV6_VPC_CIDR_KEYS = [
  'AmazonProvidedIpv6CidrBlock',
  'Ipv6CidrBlock',
  'Ipv6IpamPoolId',
  'Ipv6Pool',
  'Ipv6NetmaskLength',
];

const TARGET_GROUP_PATHS = (actions: string): readonly string[] => [
  `${actions}.*.TargetGroupArn`,
  `${actions}.*.ForwardConfig.TargetGroups.*.TargetGroupArn`,
];

const EIP_ASSOCIATION_KEYS = new Set([
  'AllocationId',
  'EIP',
  'InstanceId',
  'NetworkInterfaceId',
  'PrivateIpAddress',
]);
const EIP_ASSOCIATION: SiblingMover = {
  moverType: 'AWS::EC2::EIPAssociation',
  paths: ['InstanceId'],
  movingProperties: EIP_ASSOCIATION_KEYS,
};
/**
 * `AWS::EC2::NetworkInterfaceAttachment` is not followed: it is always secondary, and `PublicIp`
 * belongs to the primary interface.
 */
const EIP_ASSOCIATION_BY_ENI: SiblingMover = {
  moverType: 'AWS::EC2::EIPAssociation',
  paths: ['NetworkInterfaceId'],
  viaOwnerPath: 'NetworkInterfaces.*.NetworkInterfaceId',
  movingProperties: EIP_ASSOCIATION_KEYS,
};
const EIP_WITH_INSTANCE: SiblingMover = {
  moverType: 'AWS::EC2::EIP',
  paths: ['InstanceId'],
  movingProperties: new Set(['InstanceId']),
};
const VPC_CIDR_BLOCK: SiblingMover = {
  moverType: 'AWS::EC2::VPCCidrBlock',
  paths: ['VpcId'],
  movingProperties: new Set([
    'VpcId',
    'CidrBlock',
    'Ipv4IpamPoolId',
    'Ipv4NetmaskLength',
    ...IPV6_VPC_CIDR_KEYS,
    'Ipv6CidrBlockNetworkBorderGroup',
  ]),
};
const clusterPort = (
  moverType: string,
  ports: readonly string[] = ['Port'],
  viaOwnerPath = 'DBClusterIdentifier'
): readonly SiblingMover[] => [
  { moverType, paths: [], viaOwnerPath, namedByOwner: true, movingProperties: new Set(ports) },
];
const BPA_EXCLUSION_KEYS = new Set(['InternetGatewayExclusionMode', 'SubnetId', 'VpcId']);

const rows = (
  byAttr: Record<string, readonly SiblingMover[]>
): Readonly<Record<string, readonly SiblingMover[]>> => Object.freeze(byAttr);

/** Preview only, except a row with `ordersReaders`: the DAG has no edge from mover to reader. */
export const SIBLING_MOVED_ATTRS: Readonly<
  Record<string, Readonly<Record<string, readonly SiblingMover[]>>>
> = Object.freeze({
  'AWS::ElasticLoadBalancingV2::TargetGroup': rows({
    LoadBalancerArns: [
      {
        moverType: 'AWS::ElasticLoadBalancingV2::Listener',
        paths: TARGET_GROUP_PATHS('DefaultActions'),
        movingProperties: new Set(['DefaultActions']),
      },
      {
        moverType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
        paths: TARGET_GROUP_PATHS('Actions'),
        movingProperties: new Set(['Actions']),
      },
    ],
  }),
  'AWS::EC2::Instance': rows({
    PublicIp: [EIP_ASSOCIATION, EIP_ASSOCIATION_BY_ENI, EIP_WITH_INSTANCE],
    PublicDnsName: [EIP_ASSOCIATION, EIP_ASSOCIATION_BY_ENI, EIP_WITH_INSTANCE],
  }),
  'AWS::EC2::VPC': rows({
    Ipv6CidrBlocks: [
      {
        ...VPC_CIDR_BLOCK,
        ordersReaders: true,
        applies: (props) =>
          IPV6_VPC_CIDR_KEYS.some((key) => props[key] !== undefined && props[key] !== false),
      },
    ],
    CidrBlockAssociations: [VPC_CIDR_BLOCK],
  }),
  'AWS::EC2::Subnet': rows({
    Ipv6CidrBlocks: [
      {
        moverType: 'AWS::EC2::SubnetCidrBlock',
        paths: ['SubnetId'],
        movingProperties: new Set([
          'SubnetId',
          'Ipv6CidrBlock',
          'Ipv6IpamPoolId',
          'Ipv6NetmaskLength',
        ]),
      },
    ],
    NetworkAclAssociationId: [
      {
        moverType: 'AWS::EC2::SubnetNetworkAclAssociation',
        paths: ['SubnetId'],
        movingProperties: new Set(['SubnetId', 'NetworkAclId']),
      },
    ],
    BlockPublicAccessStates: [
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessExclusion',
        paths: ['SubnetId'],
        movingProperties: BPA_EXCLUSION_KEYS,
      },
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessExclusion',
        paths: ['VpcId'],
        viaOwnerPath: 'VpcId',
        movingProperties: BPA_EXCLUSION_KEYS,
      },
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessOptions',
        paths: [],
        movingProperties: new Set(['InternetGatewayBlockMode']),
      },
    ],
  }),
  'AWS::RDS::DBInstance': rows({
    'Endpoint.Port': clusterPort('AWS::RDS::DBCluster'),
    // A row covers the names below it, and these two do not move.
    'Endpoint.Address': [],
    'Endpoint.HostedZoneId': [],
    Endpoint: clusterPort('AWS::RDS::DBCluster'),
  }),
  'AWS::DocDB::DBInstance': rows({ Port: clusterPort('AWS::DocDB::DBCluster') }),
  'AWS::Redshift::EndpointAccess': rows({
    Port: clusterPort('AWS::Redshift::Cluster', ['Port'], 'ClusterIdentifier'),
  }),
  'AWS::Neptune::DBInstance': rows({
    Port: clusterPort('AWS::Neptune::DBCluster', ['DBPort', 'Port']),
  }),
});

export const ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = Object.freeze({
  'AWS::Route53::HostedZone': Object.freeze({
    'HostedZoneFeatures.ChangeHistory':
      "moved by the zone's own HostedZoneFeatures tier change (go-to-k/cdkd#7822)",
  }),
});

function rowFor<T>(
  table: Readonly<Record<string, Readonly<Record<string, T>>>>,
  type: string,
  attribute: string
): T | undefined {
  if (!Object.hasOwn(table, type)) return undefined;
  const byAttr = table[type]!;
  for (const [key, row] of Object.entries(byAttr)) {
    if (attribute === key || attribute.startsWith(`${key}.`)) return row;
  }
  return undefined;
}

export function siblingMoversOf(
  type: string,
  attribute: string
): readonly SiblingMover[] | undefined {
  return rowFor(SIBLING_MOVED_ATTRS, type, attribute);
}

export function moversOfRead(type: string, attribute: string): readonly SiblingMover[] | undefined {
  if (attribute !== COMPUTED_READ) return siblingMoversOf(type, attribute);
  return Object.hasOwn(SIBLING_MOVED_ATTRS, type)
    ? Object.values(SIBLING_MOVED_ATTRS[type]!).flat()
    : undefined;
}

export function ownerOnlyMoveReason(type: string, attribute: string): string | undefined {
  return rowFor(ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER, type, attribute);
}

export function valuesAt(root: unknown, path: string): unknown[] {
  let current: unknown[] = [root];
  for (const segment of path.split('.')) {
    const next: unknown[] = [];
    for (const value of current) {
      if (value === null || typeof value !== 'object') continue;
      if (segment === '*') {
        if (Array.isArray(value)) next.push(...(value as unknown[]));
        continue;
      }
      if (Array.isArray(value) || !Object.hasOwn(value, segment)) continue;
      next.push((value as Record<string, unknown>)[segment]);
    }
    current = next;
  }
  return current;
}

// Built on first use: a module-level parser calls `getLogger` at import, before a test's logger
// mock exists.
let referenceParser: TemplateParser | undefined;

function namesOf(value: unknown, state: Pick<StackState, 'resources'>): string[] {
  const names: string[] = [];
  const strings = (v: unknown): void => {
    if (typeof v === 'string') names.push(`P:${v}`);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(strings);
  };
  strings(value);
  for (const id of (referenceParser ??= new TemplateParser()).extractReferences(value)) {
    names.push(`L:${id}`);
    const physicalId = Object.hasOwn(state.resources, id)
      ? state.resources[id]?.physicalId
      : undefined;
    if (typeof physicalId === 'string' && physicalId !== '') names.push(`P:${physicalId}`);
  }
  return names;
}

interface MovingMover {
  readonly names: ReadonlySet<string>;
  readonly everyOwner: boolean;
}

function changeMoves(change: ResourceChange, mover: SiblingMover): boolean {
  if (change.changeType === 'CREATE' || change.changeType === 'DELETE') return true;
  if (change.changeType !== 'UPDATE') return false;
  const pcs = change.propertyChanges ?? [];
  if (pcs.some((pc) => pc.requiresReplacement === true)) return true;
  return pcs.some((pc) => typeof pc.path === 'string' && mover.movingProperties.has(pc.path));
}

function movingMoversOf(
  mover: SiblingMover,
  changes: ReadonlyMap<string, ResourceChange> | ReadonlySet<string>,
  desiredTemplate: CloudFormationTemplate,
  state: Pick<StackState, 'resources'>
): MovingMover[] {
  const candidates: [string, boolean, boolean][] = [];
  if (changes instanceof Set) {
    for (const id of changes) {
      const type = Object.hasOwn(desiredTemplate.Resources, id)
        ? desiredTemplate.Resources[id]?.Type
        : Object.hasOwn(state.resources, id)
          ? state.resources[id]?.resourceType
          : undefined;
      if (type === mover.moverType) candidates.push([id, true, true]);
    }
  } else {
    for (const [logicalId, change] of changes as ReadonlyMap<string, ResourceChange>) {
      if (change.resourceType !== mover.moverType || !changeMoves(change, mover)) continue;
      candidates.push([logicalId, change.changeType !== 'DELETE', change.changeType !== 'CREATE']);
    }
  }
  const out: MovingMover[] = [];
  for (const [logicalId, desiredSide, recordedSide] of candidates) {
    const sides: Readonly<Record<string, unknown>>[] = [];
    if (desiredSide) {
      const props = Object.hasOwn(desiredTemplate.Resources, logicalId)
        ? desiredTemplate.Resources[logicalId]?.Properties
        : undefined;
      if (props) sides.push(props);
    }
    if (recordedSide) {
      const props = Object.hasOwn(state.resources, logicalId)
        ? state.resources[logicalId]?.properties
        : undefined;
      if (props) sides.push(props);
    }
    const applying = mover.applies ? sides.filter((props) => mover.applies!(props)) : sides;
    if (applying.length === 0) continue;
    if (mover.namedByOwner === true) {
      out.push({ names: foldedIds(ownNames(logicalId, state)), everyOwner: false });
      continue;
    }
    if (mover.paths.length === 0) {
      out.push({ names: new Set(), everyOwner: true });
      continue;
    }
    const names = new Set<string>();
    for (const props of applying) {
      for (const path of mover.paths) {
        for (const value of valuesAt(props, path)) {
          for (const name of namesOf(value, state)) names.add(name);
        }
      }
    }
    if (names.size > 0) out.push({ names, everyOwner: false });
  }
  return out;
}

/** AWS takes a DB cluster identifier in any case. */
const foldedIds = (names: ReadonlySet<string>): Set<string> =>
  new Set([...names].map((name) => (name.startsWith('P:') ? name.toLowerCase() : name)));

function ownNames(logicalId: string, state: Pick<StackState, 'resources'>): Set<string> {
  const names = new Set([`L:${logicalId}`]);
  const physicalId = Object.hasOwn(state.resources, logicalId)
    ? state.resources[logicalId]?.physicalId
    : undefined;
  if (typeof physicalId === 'string' && physicalId !== '') names.add(`P:${physicalId}`);
  return names;
}

/** The mover an owner names: by its id where recorded, since the template can name several. */
function namedMovers(
  path: string,
  declared: CloudFormationTemplate['Resources'][string] | undefined,
  recorded: ResourceState | undefined
): Set<string> {
  const names = new Set<string>();
  for (const value of valuesAt(declared?.Properties, path)) {
    const ref = valuesAt(value, 'Ref')[0];
    if (typeof ref === 'string') names.add(`L:${ref}`);
  }
  // An owner account can hold another cluster of the same name, so there only a `Ref` tells.
  const settled = recorded === undefined ? declared?.Properties : recorded.properties;
  const owned = valuesAt(settled, 'ResourceOwner');
  if (owned.length > 0) return names;
  for (const props of [declared?.Properties, recorded?.properties]) {
    for (const value of valuesAt(props, path)) {
      if (typeof value === 'string') names.add(`P:${value}`);
    }
  }
  return foldedIds(names);
}

function ownerNames(
  ownerId: string,
  mover: SiblingMover,
  desiredTemplate: CloudFormationTemplate,
  state: Pick<StackState, 'resources'>
): Set<string> {
  const recorded = Object.hasOwn(state.resources, ownerId) ? state.resources[ownerId] : undefined;
  if (mover.viaOwnerPath === undefined) return ownNames(ownerId, state);
  if (mover.namedByOwner === true) {
    return namedMovers(mover.viaOwnerPath, desiredTemplate.Resources[ownerId], recorded);
  }
  const names = new Set<string>();
  const sides = [
    Object.hasOwn(desiredTemplate.Resources, ownerId)
      ? desiredTemplate.Resources[ownerId]?.Properties
      : undefined,
    recorded?.properties,
  ];
  for (const props of sides) {
    if (!props) continue;
    for (const value of valuesAt(props, mover.viaOwnerPath)) {
      for (const name of namesOf(value, state)) names.add(name);
    }
  }
  return names;
}

function siblingMoveOracle(
  changes: ReadonlyMap<string, ResourceChange> | ReadonlySet<string>,
  desiredTemplate: CloudFormationTemplate,
  state: Pick<StackState, 'resources'>
): (ownerId: string, movers: readonly SiblingMover[]) => boolean {
  const cache = new Map<SiblingMover, MovingMover[]>();
  return (ownerId, movers) =>
    movers.some((mover) => {
      let moving = cache.get(mover);
      if (!moving) {
        moving = movingMoversOf(mover, changes, desiredTemplate, state);
        cache.set(mover, moving);
      }
      if (moving.length === 0) return false;
      if (moving.some((m) => m.everyOwner)) return true;
      const names = ownerNames(ownerId, mover, desiredTemplate, state);
      return moving.some((m) => [...m.names].some((name) => names.has(name)));
    });
}

export function promoteSiblingMovedAttributeDependents(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  rawGetAttRefs: Map<string, Map<string, Map<string, Set<string>>>>,
  syntheticCreateOnlyPaths: ReadonlyMap<string, SyntheticCreateOnly>,
  state: StackState,
  conditions?: Readonly<Record<string, boolean>>
): boolean {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, state);
  const ownerMoved = (ownerId: string, attribute: string): boolean => {
    const ownerType = Object.hasOwn(desiredTemplate.Resources, ownerId)
      ? desiredTemplate.Resources[ownerId]?.Type
      : undefined;
    const movers = ownerType === undefined ? undefined : moversOfRead(ownerType, attribute);
    return movers !== undefined && movesOwner(ownerId, movers);
  };

  const echoesSecret = secretEchoOracle(desiredTemplate, getAttRefsForPromotion, conditions);
  let added = false;
  for (const [dependentId, perProp] of rawGetAttRefs) {
    const change = changes.get(dependentId);
    if (!change) continue;
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
    const existingPaths = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
    const syntheticChanges: PropertyChange[] = [];
    for (const [propKey, getAttRefs] of perProp) {
      const movedIn = (refs: ReadonlyMap<string, ReadonlySet<string>>): string[] =>
        [...refs]
          .filter(
            ([upstreamId, attrs]) =>
              upstreamId !== dependentId && [...attrs].some((attr) => ownerMoved(upstreamId, attr))
          )
          .map(([upstreamId]) => upstreamId);
      if (movedIn(getAttRefs).length === 0) continue;
      const used = usedParts(
        desiredTemplate.Resources[dependentId]?.Properties?.[propKey],
        conditions
      );
      const matchedUpstreams = movedIn(getAttRefsForPromotion(used));
      if (matchedUpstreams.length === 0) continue;
      const ceiling = (): Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'> =>
        this.syntheticCeiling(
          change.resourceType,
          propKey,
          syntheticCreateOnlyPaths,
          {
            value: used,
            upstreams: matchedUpstreams,
            typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
            isPublicParameter: (id) => isPublicParameter(desiredTemplate, id),
            movesVisibly: visibleMove(
              getAttRefsForPromotion,
              echoesSecret,
              (id, attr) => id !== dependentId && ownerMoved(id, attr)
            ),
            recorded: change.currentProperties?.[propKey],
          },
          siblingsOf(change)
        );
      if (existingPaths.has(propKey)) {
        if (raiseSyntheticRow(change, propKey, ceiling)) {
          added = true;
          continue;
        }
        markNewValueKnownAfterDeploy(change, propKey, this.replacementRules);
        continue;
      }
      syntheticChanges.push({
        path: propKey,
        oldValue: change.currentProperties?.[propKey],
        newValue: change.desiredProperties?.[propKey],
        ...ceiling(),
        inPlacePropagated: true,
      });
    }
    if (syntheticChanges.length === 0) continue;
    added = true;
    if (change.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = syntheticChanges;
      this.logger.debug(
        safeMsg`UPDATE (sibling-moved attr propagated): ${dependentId} reads a value another resource may move in this deploy`
      );
    } else {
      change.propertyChanges = [...(change.propertyChanges ?? []), ...syntheticChanges];
    }
  }
  return added;
}

export function readsSiblingMovedValue(
  value: unknown,
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): boolean {
  return siblingMovedValueReader(changes, desiredTemplate, state)(value);
}

export function siblingMovedValueReader(
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): (value: unknown) => boolean {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, state);
  return (value) => readsOwnerMovedBy(value, desiredTemplate, movesOwner);
}

/** Whether `value` reads an attribute whose record follows a resource this plan updates. */
export function followsPlannedMover(
  value: unknown,
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  resources: StackState['resources']
): boolean {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, { resources });
  return readsOwnerMovedBy(value, desiredTemplate, (ownerId, movers) =>
    movesOwner(
      ownerId,
      movers.filter((mover) => mover.namedByOwner === true)
    )
  );
}

function readsOwnerMovedBy(
  value: unknown,
  desiredTemplate: CloudFormationTemplate,
  movesOwner: (ownerId: string, movers: readonly SiblingMover[]) => boolean
): boolean {
  for (const [ownerId, attrs] of getAttRefsForPromotion(value)) {
    const ownerType = Object.hasOwn(desiredTemplate.Resources, ownerId)
      ? desiredTemplate.Resources[ownerId]?.Type
      : undefined;
    if (ownerType === undefined) continue;
    for (const attr of attrs) {
      const movers = moversOfRead(ownerType, attr);
      if (movers !== undefined && movesOwner(ownerId, movers)) return true;
    }
  }
  return false;
}

export function siblingMovedOwners(
  desiredTemplate: CloudFormationTemplate,
  state: StackState,
  moverIds: ReadonlySet<string>
): string[] {
  if (moverIds.size === 0) return [];
  const movesOwner = siblingMoveOracle(moverIds, desiredTemplate, state);
  return Object.entries(desiredTemplate.Resources)
    .filter(
      ([ownerId, resource]) =>
        Object.hasOwn(SIBLING_MOVED_ATTRS, resource.Type) &&
        movesOwner(ownerId, Object.values(SIBLING_MOVED_ATTRS[resource.Type]!).flat())
    )
    .map(([ownerId]) => ownerId);
}
