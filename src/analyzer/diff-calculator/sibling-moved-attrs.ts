import type { CloudFormationTemplate } from '../../types/resource.js';
import type { PropertyChange, ResourceChange, StackState } from '../../types/state.js';
import type { DiffCalculator } from '../diff-calculator.js';
import { TemplateParser } from '../template-parser.js';
import { safeMsg } from '../../utils/display-safe.js';
import { type SyntheticCreateOnly, markNewValueKnownAfterDeploy, siblingsOf } from './shared.js';
import { extractGetAttRefs } from './in-place-promotion.js';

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
   * The mover names a resource the OWNER names at this path, not the owner
   * itself: an Elastic IP associated with the network interface an instance
   * attaches, an exclusion of the subnet's VPC.
   */
  readonly viaOwnerPath?: string;
  /**
   * Top-level mover properties whose in-place change moves the attribute. A
   * create, a delete and a replacement always do; a `Tags` edit never does.
   */
  readonly movingProperties: ReadonlySet<string>;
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
 * By a network interface the instance launches with. An interface attached by
 * an `AWS::EC2::NetworkInterfaceAttachment` is deliberately not followed: it
 * is always a secondary one (the primary is fixed at launch), and the
 * instance's `PublicIp` / `PublicDnsName` are its primary interface's.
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
const BPA_EXCLUSION_KEYS = new Set(['InternetGatewayExclusionMode', 'SubnetId', 'VpcId']);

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
        movingProperties: new Set(['DefaultActions']),
      },
      {
        moverType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
        paths: TARGET_GROUP_PATHS('Actions'),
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
        movingProperties: new Set([
          'SubnetId',
          'Ipv6CidrBlock',
          'Ipv6IpamPoolId',
          'Ipv6NetmaskLength',
        ]),
      },
    ],
    // Replacing the association answers a new id; deleting it falls back to
    // the VPC's default ACL association.
    NetworkAclAssociationId: [
      {
        moverType: 'AWS::EC2::SubnetNetworkAclAssociation',
        paths: ['SubnetId'],
        movingProperties: new Set(['SubnetId', 'NetworkAclId']),
      },
    ],
    // An exclusion of the subnet or its VPC, and the region's block mode.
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

// Built on first use: the parser takes a logger, and a module-level one would
// call `getLogger` at import time, before a test's logger mock exists.
let referenceParser: TemplateParser | undefined;

/**
 * The names a value gives its target, over-matching on purpose (the promotion
 * is speculative): `L:<id>` for every resource it references by any intrinsic
 * (`Ref`, `Fn::GetAtt`, inside `Fn::If` / `Fn::Select` / `Fn::Join` /
 * `Fn::Sub`, ...) plus that resource's recorded physical id, and `P:<s>` for
 * every string leaf (a literal, or a recorded physical id).
 */
function namesOf(value: unknown, state: StackState): string[] {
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
  return pcs.some((pc) => typeof pc.path === 'string' && mover.movingProperties.has(pc.path));
}

/**
 * The movers of one {@link SiblingMover} row this plan moves, with what each
 * names: the template side for a create or update, the recorded side for an
 * update or delete (an update re-pointing the mover moves both targets).
 *
 * With `changes` a set of ids, those of the mover type whatever their change
 * (template and recorded sides): the owners a LATER promotion pass may still
 * move (a mover promoted by a replaced resource it reads).
 */
function movingMoversOf(
  mover: SiblingMover,
  changes: ReadonlyMap<string, ResourceChange> | ReadonlySet<string>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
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
      for (const name of namesOf(value, state)) names.add(name);
    }
  }
  return names;
}

/**
 * Does this plan move an attribute of `ownerId` through one of `movers`?
 * Memoized per mover row for one pass over `changes`.
 */
function siblingMoveOracle(
  changes: ReadonlyMap<string, ResourceChange> | ReadonlySet<string>,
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
      const matchedUpstreams = [...getAttRefs]
        .filter(
          ([upstreamId, attrs]) =>
            upstreamId !== dependentId && [...attrs].some((attr) => ownerMoved(upstreamId, attr))
        )
        .map(([upstreamId]) => upstreamId);
      if (matchedUpstreams.length === 0) continue;
      if (existingPaths.has(propKey)) {
        markNewValueKnownAfterDeploy(change, propKey);
        continue;
      }
      syntheticChanges.push({
        path: propKey,
        oldValue: change.currentProperties?.[propKey],
        newValue: change.desiredProperties?.[propKey],
        ...this.syntheticCeiling(
          change.resourceType,
          propKey,
          syntheticCreateOnlyPaths,
          {
            value: desiredTemplate.Resources[dependentId]?.Properties?.[propKey],
            upstreams: matchedUpstreams,
            typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
            writeOnlyThroughReferences: false,
          },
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
 * go-to-k/cdkd#8789: whether `value` (a stack output's `Value`) reads an
 * attribute a sibling mover in `changes` moves, by the rule that promotes a
 * same-stack reader ({@link promoteSiblingMovedAttributeDependents}). The
 * cross-stack preview asks it, so a consumer importing such an output sees
 * what a same-stack reader sees.
 */
export function readsSiblingMovedValue(
  value: unknown,
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): boolean {
  return siblingMovedValueReader(changes, desiredTemplate, state)(value);
}

/**
 * {@link readsSiblingMovedValue} for many values over one plan: the mover
 * oracle is built once.
 */
export function siblingMovedValueReader(
  changes: ReadonlyMap<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  state: StackState
): (value: unknown) => boolean {
  const movesOwner = siblingMoveOracle(changes, desiredTemplate, state);
  return (value) => readsOwnerMovedBy(value, desiredTemplate, movesOwner);
}

function readsOwnerMovedBy(
  value: unknown,
  desiredTemplate: CloudFormationTemplate,
  movesOwner: (ownerId: string, movers: readonly SiblingMover[]) => boolean
): boolean {
  for (const [ownerId, attrs] of extractGetAttRefs(value)) {
    const ownerType = Object.hasOwn(desiredTemplate.Resources, ownerId)
      ? desiredTemplate.Resources[ownerId]?.Type
      : undefined;
    if (ownerType === undefined) continue;
    for (const attr of attrs) {
      const movers = siblingMoversOf(ownerType, attr);
      if (movers !== undefined && movesOwner(ownerId, movers)) return true;
    }
  }
  return false;
}

/**
 * The owners the given movers name, whatever their change, for the
 * create-only load of the owners' readers (`loadSyntheticCreateOnlyPaths`).
 * The load calls it with the changed resources and again with every resource
 * a change reaches: a pass may promote a reached mover later (an association
 * reading a replaced Elastic IP), while one no change reaches is never moved
 * and costs no schema read.
 */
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
