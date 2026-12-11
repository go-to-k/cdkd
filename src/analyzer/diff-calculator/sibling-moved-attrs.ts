import type { CloudFormationTemplate } from '../../types/resource.js';
import type { PropertyChange, ResourceChange, StackState } from '../../types/state.js';
import { splitGetAttStringForm } from '../../deployment/secret-redaction.js';
import type { DiffCalculator } from '../diff-calculator.js';
import { safeMsg } from '../../utils/display-safe.js';
import { type SyntheticCreateOnly, markNewValueKnownAfterDeploy, siblingsOf } from './shared.js';

/**
 * One resource type whose create, update or delete moves an attribute of
 * ANOTHER resource it names (go-to-k/cdkd#8032).
 */
export interface SiblingMover {
  readonly moverType: string;
  /**
   * Property paths of the mover naming the owner (or, with `viaOwnerPath`, the
   * resource the owner names there). `*` walks every array element. Empty for
   * a mover with no target: it moves the attribute of every owner.
   */
  readonly paths: readonly string[];
  /**
   * How a template value at a path names its target: a `Ref` of it, or a
   * `Fn::GetAtt` of one of these attributes (the target's identifier). A
   * recorded value names it by the target's physical id.
   */
  readonly namedByGetAtt: readonly string[];
  /**
   * The mover names a resource the OWNER names at this path, not the owner
   * itself: an Elastic IP associated with the network interface an instance
   * attaches, an exclusion of the subnet's VPC.
   */
  readonly viaOwnerPath?: string;
  /**
   * Top-level mover properties whose in-place change moves the attribute, or
   * `'any'`. A create, a delete and a replacement always do.
   */
  readonly movingProperties: ReadonlySet<string> | 'any';
  /** The mover moves the attribute only when its properties satisfy this. */
  readonly applies?: (properties: Readonly<Record<string, unknown>>) => boolean;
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

const EIP_ASSOCIATION: SiblingMover = {
  moverType: 'AWS::EC2::EIPAssociation',
  paths: ['InstanceId'],
  namedByGetAtt: ['InstanceId'],
  movingProperties: 'any',
};
const EIP_ASSOCIATION_BY_ENI: SiblingMover = {
  moverType: 'AWS::EC2::EIPAssociation',
  paths: ['NetworkInterfaceId'],
  namedByGetAtt: ['Id'],
  viaOwnerPath: 'NetworkInterfaces.*.NetworkInterfaceId',
  movingProperties: 'any',
};
const EIP_WITH_INSTANCE: SiblingMover = {
  moverType: 'AWS::EC2::EIP',
  paths: ['InstanceId'],
  namedByGetAtt: ['InstanceId'],
  movingProperties: new Set(['InstanceId']),
};
const VPC_CIDR_BLOCK: SiblingMover = {
  moverType: 'AWS::EC2::VPCCidrBlock',
  paths: ['VpcId'],
  namedByGetAtt: ['VpcId'],
  movingProperties: 'any',
};

const rows = (
  byAttr: Record<string, readonly SiblingMover[]>
): Readonly<Record<string, readonly SiblingMover[]>> => Object.freeze(byAttr);

/**
 * go-to-k/cdkd#8032: attributes ANOTHER resource moves, keyed owner type ->
 * attribute -> the movers. A row's key also covers its dotted members
 * (`BlockPublicAccessStates.InternetGatewayBlockMode`).
 *
 * The diff resolves such an attribute from AWS's current value, so a plan that
 * creates, updates or deletes a mover would otherwise show the attribute's
 * readers unchanged; `promoteSiblingMovedAttributeDependents` shows them as a
 * possible update instead.
 *
 * Preview only, no DAG edge from mover to reader: a reader that does not
 * `DependsOn` the mover may resolve before it runs, as CloudFormation's does
 * (it pins the pre-mover value); the engine re-resolves the promoted reader
 * and skips it when the value has not moved yet.
 *
 * Every always-live attribute (`isAlwaysLiveAttribute`) is a row here or in
 * {@link ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER} (fenced).
 */
export const SIBLING_MOVED_ATTRS: Readonly<
  Record<string, Readonly<Record<string, readonly SiblingMover[]>>>
> = Object.freeze({
  // A Listener / ListenerRule forwarding to the group attaches its load balancer.
  'AWS::ElasticLoadBalancingV2::TargetGroup': rows({
    LoadBalancerArns: [
      {
        moverType: 'AWS::ElasticLoadBalancingV2::Listener',
        paths: TARGET_GROUP_PATHS('DefaultActions'),
        namedByGetAtt: ['TargetGroupArn'],
        movingProperties: new Set(['DefaultActions']),
      },
      {
        moverType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
        paths: TARGET_GROUP_PATHS('Actions'),
        namedByGetAtt: ['TargetGroupArn'],
        movingProperties: new Set(['Actions']),
      },
    ],
  }),
  // An Elastic IP replaces the launch-time public address and DNS name.
  'AWS::EC2::Instance': rows({
    PublicIp: [EIP_ASSOCIATION, EIP_ASSOCIATION_BY_ENI, EIP_WITH_INSTANCE],
    PublicDnsName: [EIP_ASSOCIATION, EIP_ASSOCIATION_BY_ENI, EIP_WITH_INSTANCE],
  }),
  // A VPCCidrBlock associates a secondary block (go-to-k/cdkd#6232).
  'AWS::EC2::VPC': rows({
    Ipv6CidrBlocks: [
      {
        ...VPC_CIDR_BLOCK,
        applies: (props) =>
          IPV6_VPC_CIDR_KEYS.some((key) => props[key] !== undefined && props[key] !== false),
      },
    ],
    CidrBlockAssociations: [VPC_CIDR_BLOCK],
  }),
  'AWS::EC2::Subnet': rows({
    // Also moved by the subnet's own `Ipv6CidrBlock(s)` update, a property of
    // the same name the in-place pass already matches.
    Ipv6CidrBlocks: [
      {
        moverType: 'AWS::EC2::SubnetCidrBlock',
        paths: ['SubnetId'],
        namedByGetAtt: ['SubnetId'],
        movingProperties: 'any',
      },
    ],
    // Replacing the association answers a new id; deleting it falls back to
    // the VPC's default ACL association.
    NetworkAclAssociationId: [
      {
        moverType: 'AWS::EC2::SubnetNetworkAclAssociation',
        paths: ['SubnetId'],
        namedByGetAtt: ['SubnetId'],
        movingProperties: 'any',
      },
    ],
    // An exclusion of the subnet or its VPC, and the region's block mode.
    BlockPublicAccessStates: [
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessExclusion',
        paths: ['SubnetId'],
        namedByGetAtt: ['SubnetId'],
        movingProperties: 'any',
      },
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessExclusion',
        paths: ['VpcId'],
        namedByGetAtt: ['VpcId'],
        viaOwnerPath: 'VpcId',
        movingProperties: 'any',
      },
      {
        moverType: 'AWS::EC2::VPCBlockPublicAccessOptions',
        paths: [],
        namedByGetAtt: [],
        movingProperties: 'any',
      },
    ],
  }),
});

/**
 * go-to-k/cdkd#8032: always-live attributes no other resource in a template
 * moves, each with the reason. Their own update is the in-place pass's.
 */
export const ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = Object.freeze({
  'AWS::Route53::HostedZone': Object.freeze({
    'HostedZoneFeatures.ChangeHistory':
      "moved by the zone's own HostedZoneFeatures tier change (go-to-k/cdkd#7822)",
  }),
});

/** The rows of `table` whose key is `attribute` or a dotted parent of it. */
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

/** The movers of `type`'s `attribute`, or `undefined` when no sibling moves it. */
export function siblingMoversOf(
  type: string,
  attribute: string
): readonly SiblingMover[] | undefined {
  return rowFor(SIBLING_MOVED_ATTRS, type, attribute);
}

/** Why only its owner moves `type`'s always-live `attribute`, if it is listed so. */
export function ownerOnlyMoveReason(type: string, attribute: string): string | undefined {
  return rowFor(ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER, type, attribute);
}

/** The values at a dotted `path` (`*` = every array element). */
function valuesAt(root: unknown, path: string): unknown[] {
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

/**
 * The names a value gives its target: `L:<logicalId>` for a template `Ref` /
 * identifier `Fn::GetAtt`, plus that resource's recorded physical id, and
 * `P:<id>` for a literal or recorded string.
 */
function namesOf(value: unknown, namedByGetAtt: readonly string[], state: StackState): string[] {
  if (typeof value === 'string') return [`P:${value}`];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).length !== 1) return [];
  let id: string | undefined;
  if (typeof obj['Ref'] === 'string') {
    id = obj['Ref'];
  } else if ('Fn::GetAtt' in obj) {
    const ga = obj['Fn::GetAtt'];
    let target: { logicalId: string; attributeName: string } | undefined;
    if (Array.isArray(ga) && typeof ga[0] === 'string' && typeof ga[1] === 'string') {
      target = { logicalId: ga[0], attributeName: ga[1] };
    } else if (typeof ga === 'string') {
      target = splitGetAttStringForm(ga);
    }
    if (target && namedByGetAtt.includes(target.attributeName)) id = target.logicalId;
  }
  if (id === undefined) return [];
  const names = [`L:${id}`];
  const physicalId = Object.hasOwn(state.resources, id)
    ? state.resources[id]?.physicalId
    : undefined;
  if (typeof physicalId === 'string' && physicalId !== '') names.push(`P:${physicalId}`);
  return names;
}

/** A mover change this plan carries, with the names it gives its targets. */
interface MovingMover {
  readonly names: ReadonlySet<string>;
  readonly everyOwner: boolean;
}

/** Does `change` (a mover's) move the attribute in this deploy? */
function changeMoves(change: ResourceChange, mover: SiblingMover): boolean {
  if (change.changeType === 'CREATE' || change.changeType === 'DELETE') return true;
  if (change.changeType !== 'UPDATE') return false;
  const pcs = change.propertyChanges ?? [];
  if (pcs.some((pc) => pc.requiresReplacement === true)) return true;
  if (mover.movingProperties === 'any') return pcs.length > 0;
  const moving = mover.movingProperties;
  return pcs.some((pc) => typeof pc.path === 'string' && moving.has(pc.path));
}

/**
 * The movers of one {@link SiblingMover} row this plan moves, with what each
 * names: the template side for a create or update, the recorded side for an
 * update or delete (an update re-pointing the mover moves both targets).
 */
function movingMoversOf(
  mover: SiblingMover,
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): MovingMover[] {
  const out: MovingMover[] = [];
  for (const [logicalId, change] of changes) {
    if (change.resourceType !== mover.moverType || !changeMoves(change, mover)) continue;
    const sides: Readonly<Record<string, unknown>>[] = [];
    if (change.changeType !== 'DELETE') {
      const props = Object.hasOwn(desiredTemplate.Resources, logicalId)
        ? desiredTemplate.Resources[logicalId]?.Properties
        : undefined;
      if (props) sides.push(props);
    }
    if (change.changeType !== 'CREATE') {
      const props = Object.hasOwn(state.resources, logicalId)
        ? state.resources[logicalId]?.properties
        : undefined;
      if (props) sides.push(props);
    }
    const applying = mover.applies ? sides.filter((props) => mover.applies!(props)) : sides;
    if (applying.length === 0) continue;
    if (mover.paths.length === 0) {
      out.push({ names: new Set(), everyOwner: true });
      continue;
    }
    const names = new Set<string>();
    for (const props of applying) {
      for (const path of mover.paths) {
        for (const value of valuesAt(props, path)) {
          for (const name of namesOf(value, mover.namedByGetAtt, state)) names.add(name);
        }
      }
    }
    if (names.size > 0) out.push({ names, everyOwner: false });
  }
  return out;
}

/** The names that identify `ownerId` to a mover of `mover`'s row. */
function ownerNames(
  ownerId: string,
  mover: SiblingMover,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): Set<string> {
  const recorded = Object.hasOwn(state.resources, ownerId) ? state.resources[ownerId] : undefined;
  if (mover.viaOwnerPath === undefined) {
    const names = new Set([`L:${ownerId}`]);
    if (recorded && recorded.physicalId !== '') names.add(`P:${recorded.physicalId}`);
    return names;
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
      for (const name of namesOf(value, mover.namedByGetAtt, state)) names.add(name);
    }
  }
  return names;
}

/**
 * Does this plan move an attribute of `ownerId` through one of `movers`?
 * Memoized per mover row for one pass over `changes`.
 */
function siblingMoveOracle(
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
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

/**
 * go-to-k/cdkd#8032: promote the readers of an attribute a SIBLING resource
 * moves ({@link SIBLING_MOVED_ATTRS}) when this plan creates, updates or
 * deletes such a mover naming the attribute's owner: a Listener forwarding to
 * a target group moves its `LoadBalancerArns`, an Elastic IP association an
 * instance's `PublicIp`. The diff resolved the reader against the value
 * before the mover runs, so without this it shows the reader unchanged in
 * `cdkd diff`, `--require-approval` and `--fail-on`.
 *
 * Speculative, as the in-place pass: the engine re-resolves the promoted
 * reader and skips it when the value has not moved (or not yet: no edge
 * orders the reader after the mover, see {@link SIBLING_MOVED_ATTRS}).
 *
 * @returns whether any synthetic PropertyChange was added (the fixpoint signal).
 */
export function promoteSiblingMovedAttributeDependents(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  rawGetAttRefs: Map<string, Map<string, Map<string, Set<string>>>>,
  syntheticCreateOnlyPaths: ReadonlyMap<string, SyntheticCreateOnly>,
  state: StackState
): boolean {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, state);
  const ownerMoved = (ownerId: string, attribute: string): boolean => {
    const ownerType = Object.hasOwn(desiredTemplate.Resources, ownerId)
      ? desiredTemplate.Resources[ownerId]?.Type
      : undefined;
    const movers = ownerType === undefined ? undefined : siblingMoversOf(ownerType, attribute);
    return movers !== undefined && movesOwner(ownerId, movers);
  };

  let added = false;
  for (const [dependentId, perProp] of rawGetAttRefs) {
    const change = changes.get(dependentId);
    if (!change) continue;
    // CREATE resolves fresh at provision time; DELETE is going away.
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
    const existingPaths = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
    const syntheticChanges: PropertyChange[] = [];
    for (const [propKey, getAttRefs] of perProp) {
      const matched = [...getAttRefs].some(
        ([upstreamId, attrs]) =>
          upstreamId !== dependentId && [...attrs].some((attr) => ownerMoved(upstreamId, attr))
      );
      if (!matched) continue;
      if (existingPaths.has(propKey)) {
        markNewValueKnownAfterDeploy(change, propKey);
        continue;
      }
      syntheticChanges.push({
        path: propKey,
        oldValue: change.currentProperties?.[propKey],
        newValue: change.desiredProperties?.[propKey],
        requiresReplacement: this.syntheticRequiresReplacement(
          change.resourceType,
          propKey,
          syntheticCreateOnlyPaths,
          false,
          siblingsOf(change)
        ),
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

/**
 * The owners whose sibling-moved attributes this plan may move, to seed the
 * create-only load of their readers (`loadSyntheticCreateOnlyPaths`).
 */
export function siblingMovedOwners(
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): string[] {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, state);
  return Object.entries(desiredTemplate.Resources)
    .filter(
      ([ownerId, resource]) =>
        Object.hasOwn(SIBLING_MOVED_ATTRS, resource.Type) &&
        movesOwner(ownerId, Object.values(SIBLING_MOVED_ATTRS[resource.Type]!).flat())
    )
    .map(([ownerId]) => ownerId);
}
