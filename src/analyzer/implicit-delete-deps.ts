import * as cc from '../provisioning/cc-top-level-removals.js';
import { anomalyBandDeleteEdges } from './anomaly-band-delete-edges.js';
import { apiGatewayTargetId, retainedApiGatewayChild } from './api-gateway-retained-references.js';
import { connectCampaignDeleteEdges } from './connect-campaign-delete-edges.js';
import { lambdaVpcNames, namesVpcTarget } from './lambda-vpc-deps.js';

/**
 * Deploy and destroy share AWS deletion constraints beyond the reversed
 * Ref / Fn::GetAtt / DependsOn graph. Each key lists types that must go
 * BEFORE it, e.g. delete every Route before any RouteTable.
 *
 * A type pair orders every resource of one type against every resource of
 * another, whether or not either names the other, so it is ADVISORY
 * (go-to-k/cdkd#7888): {@link advisoryTypePairEdges} drops a pair edge that
 * would close a cycle with the edges a delete already holds (recorded
 * dependencies and the per-resource edges of
 * {@link computeImplicitDeleteEdges}), and every graph built from this table
 * goes through it. An order a resource's own reference justifies (a VPC
 * Lambda before the subnets and security groups its `VpcConfig` names) is a
 * per-resource edge, never a pair here: a pair over a type that ANY resource
 * can depend on (a Lambda an IAM policy names, which a construct's
 * `node.addDependency` puts under a security group) contradicts the recorded
 * graph.
 */
export const IMPLICIT_DELETE_DEPENDENCIES: Record<string, readonly string[]> = {
  // IGW must be deleted AFTER VPCGatewayAttachment, and AFTER the NAT
  // Gateway. A NAT Gateway holds an Elastic IP mapped to the VPC's public
  // address space; until the NAT is gone (which releases/decouples the EIP),
  // EC2 rejects the IGW detach with `Network vpc-xxx has some mapped public
  // address(es)` and the IGW delete then hangs. CloudFormation enforces this
  // same NAT-before-IGW ordering.
  'AWS::EC2::InternetGateway': ['AWS::EC2::VPCGatewayAttachment', 'AWS::EC2::NatGateway'],

  // VPCGatewayAttachment (the IGW<->VPC attachment) must be detached AFTER the
  // NAT Gateway is gone — same `mapped public address(es)` rejection as the IGW
  // delete above (the detach is the operation that actually trips the error).
  'AWS::EC2::VPCGatewayAttachment': ['AWS::EC2::NatGateway'],

  // EventBus must be deleted AFTER Rules on that bus
  'AWS::Events::EventBus': ['AWS::Events::Rule'],

  // Athena workgroup must be deleted AFTER its named queries
  'AWS::Athena::WorkGroup': ['AWS::Athena::NamedQuery'],

  // CloudFront managed-policy-style resources must be deleted AFTER
  // any Distribution that references them
  'AWS::CloudFront::ResponseHeadersPolicy': ['AWS::CloudFront::Distribution'],
  'AWS::CloudFront::CachePolicy': ['AWS::CloudFront::Distribution'],
  'AWS::CloudFront::OriginAccessControl': ['AWS::CloudFront::Distribution'],

  // VPC must be deleted AFTER all VPC-dependent resources
  'AWS::EC2::VPC': [
    'AWS::EC2::Subnet',
    'AWS::EC2::SecurityGroup',
    'AWS::EC2::InternetGateway',
    'AWS::EC2::EgressOnlyInternetGateway',
    'AWS::EC2::VPCGatewayAttachment',
    'AWS::EC2::RouteTable',
  ],

  // Subnet must be deleted AFTER its route table associations. A VPC
  // Lambda's ENI order is per resource (`computeLambdaVpcEdges`).
  'AWS::EC2::Subnet': ['AWS::EC2::SubnetRouteTableAssociation'],

  // RouteTable must be deleted AFTER Route and Association
  'AWS::EC2::RouteTable': ['AWS::EC2::Route', 'AWS::EC2::SubnetRouteTableAssociation'],

  // SecurityGroup must be deleted AFTER its standalone rules. A VPC
  // Lambda's ENI order is per resource (`computeLambdaVpcEdges`).
  'AWS::EC2::SecurityGroup': ['AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress'],

  // go-to-k/cdkd#7936: a role must be deleted AFTER an event source mapping
  // deleted in the same pass. Lambda removes a VPC mapping's interfaces only
  // while the role they were made under exists, and the role's delete waits
  // for them only once a mapping's delete has registered
  // (`esm-role-interface-wait.ts`). A destroy already orders mapping ->
  // function -> role; this covers the pairs with no recorded edge: an old
  // role a replacement superseded beside a mapping the template removed.
  // A type pair cannot see the mapping's source kind, so it also orders a
  // role after an SQS / Kinesis / DynamoDB mapping (behind #7934's gone wait,
  // seconds); accepted over a per-resource edge for this rare pairing.
  'AWS::IAM::Role': ['AWS::Lambda::EventSourceMapping'],
};

/**
 * The types {@link IMPLICIT_DELETE_DEPENDENCIES} says must be deleted before
 * `type`, read by own key: `type` can come from a state file, and an
 * inherited name (`constructor`) answers none (go-to-k/cdkd#7073).
 */
export function typesDeletedBefore(type: string): readonly string[] {
  return Object.prototype.hasOwnProperty.call(IMPLICIT_DELETE_DEPENDENCIES, type)
    ? IMPLICIT_DELETE_DEPENDENCIES[type]!
    : [];
}

/**
 * A single implicit delete-ordering edge: the resource at `before` (logical id)
 * must finish deleting BEFORE the resource at `after` (logical id).
 *
 * Unlike {@link IMPLICIT_DELETE_DEPENDENCIES} (which expresses ordering between
 * TYPES, so every instance of type X orders against every instance of type Y),
 * these edges are computed per-RESOURCE — they are derived from the actual
 * references one resource carries, so they can express "this specific composite
 * alarm before this specific metric alarm" without forcing an all-pairs rule.
 */
export interface ImplicitDeleteEdge {
  /** Logical id of the resource that must be deleted first. */
  before: string;
  /** Logical id of the resource that must be deleted after `before`. */
  after: string;
}

/** Only the cleanup pass supplies this projection. JSON records cannot set it. */
export const cleanupRetainedRefs = Symbol('cleanupRetainedRefs');
const cleanupTargetArn = Symbol('cleanupTargetArn');
const cleanupApiTarget = Symbol('cleanupApiTarget');

/** Carry the target identity through cleanup without the readback bag. */
export interface CleanupTarget {
  readonly [cleanupTargetArn]?: string;
  readonly [cleanupApiTarget]?: string;
}

/** Common input for the deploy DELETE phase and standalone destroy. */
export interface DeleteOrderingResource extends CleanupTarget {
  resourceType: string;
  physicalId?: string;
  attributes?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  /** What cdkd last read from AWS, when the record holds it. */
  observedProperties?: Record<string, unknown>;
  [cleanupRetainedRefs]?: ReadonlySet<string>;
  dependencies?: readonly string[];
}

const IAM_ROLE_POLICY_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::ManagedPolicy',
]);

function isCustomResourceType(type: string): boolean {
  return type === 'AWS::CloudFormation::CustomResource' || type.startsWith('Custom::');
}

function recordedDependencies(resource: DeleteOrderingResource | undefined): readonly string[] {
  const deps: unknown = resource?.dependencies;
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

/**
 * Matches one alarm-state function token in a CompositeAlarm `AlarmRule`:
 *   ALARM("name") | OK('name') | INSUFFICIENT_DATA(name)
 * The argument is captured raw (with any surrounding quotes) and trimmed /
 * unquoted by {@link extractReferencedAlarmNames}. CloudWatch also accepts the
 * boolean literals TRUE / FALSE which carry no argument, so they never match.
 */
const ALARM_RULE_FUNCTION_REGEX = /\b(?:ALARM|OK|INSUFFICIENT_DATA)\s*\(\s*([^)]*?)\s*\)/gi;

/**
 * Extract every alarm NAME (or ARN) referenced by a CompositeAlarm `AlarmRule`
 * string. The rule references its child alarms by NAME (or ARN) as a plain
 * string — there is no `Ref` / `Fn::GetAtt`, so cdkd's DAG sees no dependency
 * edge from these references. We parse them out so a delete-ordering edge can be
 * synthesized (CloudWatch refuses to delete a metric alarm while a composite
 * alarm still references it).
 *
 * Handles the three alarm-state functions (`ALARM` / `OK` / `INSUFFICIENT_DATA`)
 * and both the bare-name and quoted-name forms. An ARN argument
 * (`arn:aws:cloudwatch:...:alarm:<name>`) is reduced to its trailing `<name>`
 * so it can be matched against a referenced alarm's `AlarmName` / physical id
 * the same way a bare name is.
 */
export function extractReferencedAlarmNames(alarmRule: string): string[] {
  const names = new Set<string>();
  for (const match of alarmRule.matchAll(ALARM_RULE_FUNCTION_REGEX)) {
    let arg = (match[1] ?? '').trim();
    if (arg.length === 0) continue;
    // Strip a single pair of surrounding quotes (single or double).
    if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
      arg = arg.slice(1, -1);
    }
    if (arg.length === 0) continue;
    // ARN form: arn:aws:cloudwatch:<region>:<acct>:alarm:<name> — reduce to the
    // trailing name so it matches an AlarmName / physical id.
    const arnAlarmMatch = /:alarm:(.+)$/.exec(arg);
    if (arnAlarmMatch?.[1]) {
      names.add(arnAlarmMatch[1]);
    } else {
      names.add(arg);
    }
  }
  return [...names];
}

/**
 * Compute per-resource delete-ordering edges that cannot be inferred from
 * Ref / Fn::GetAtt edges. Each kind is one entry of
 * {@link IMPLICIT_DELETE_EDGE_KINDS}.
 *
 * `AWS::CloudWatch::CompositeAlarm`: a composite alarm references its child
 * alarms (metric `AWS::CloudWatch::Alarm` or other composite alarms) by NAME
 * inside its `AlarmRule` string. Because the reference is a plain string (no
 * `Ref` / `Fn::GetAtt`), cdkd's DAG sees no dependency edge, so without this
 * the metric alarm can be scheduled for deletion while the composite still
 * exists — and CloudWatch rejects that with
 * `Cannot delete <alarm> as there are composite alarm(s) depending on it.`
 * We therefore emit an edge making the composite alarm delete BEFORE every
 * alarm its `AlarmRule` references (handling composite-of-composite too).
 *
 * It also deletes a custom resource BEFORE what its handler runs on
 * (go-to-k/cdkd#7208): each IAM policy on a handler's role (the delete-side
 * mirror of `DagBuilder`'s custom-resource policy edge) and, for a handler in a
 * VPC, the stack's network path. The recorded `dependencies` carry the chain
 * (custom resource -> Lambda -> role <- policy), since a record's properties
 * hold resolved values and no `Ref`.
 *
 * And a VPC Lambda BEFORE each subnet and security group its `VpcConfig`
 * names (go-to-k/cdkd#7888), for the ENI it leaves behind.
 *
 * And an alarm on an anomaly detection band BEFORE each anomaly detector
 * (go-to-k/cdkd#8608), which CloudWatch re-creates for a live band alarm.
 *
 * An edge that would close a cycle with the recorded dependencies (or an
 * earlier edge) is skipped, as `DagBuilder` skips one, so the delete graph
 * stays acyclic. The type pairs of {@link IMPLICIT_DELETE_DEPENDENCIES} are not
 * read here: they are advisory and go last ({@link advisoryTypePairEdges}).
 *
 * @param resources logical id -> resource (the subset of resources participating
 *   in the delete). Only entries whose logical id is a key in this record are
 *   considered as edge endpoints.
 * @param context every record of the stack, for the custom resource's chain
 *   through records outside `resources` (a Lambda the delete keeps). Defaults to
 *   `resources`.
 * @param existing Order already imposed by the caller, for cycle checks only.
 */
export function computeImplicitDeleteEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource> = resources,
  existing: readonly ImplicitDeleteEdge[] = []
): ImplicitDeleteEdge[] {
  const edges = [...existing];
  for (const kind of IMPLICIT_DELETE_EDGE_KINDS) {
    edges.push(...kind.compute(resources, context, edges));
  }
  return existing.length === 0 ? edges : edges.slice(existing.length);
}

/** One kind of per-resource delete edge {@link computeImplicitDeleteEdges} adds. */
export interface ImplicitDeleteEdgeKind {
  readonly name: string;
  /** The kind's edges, given the edges the kinds before it added (`existing`). */
  readonly compute: (
    resources: Record<string, DeleteOrderingResource>,
    context: Record<string, DeleteOrderingResource>,
    existing: readonly ImplicitDeleteEdge[]
  ) => ImplicitDeleteEdge[];
}

/**
 * Every per-resource delete edge kind, in the order they are added. A new kind
 * goes here, so the population test (`implicit-delete-edges-acyclic-7888`)
 * drives it through every delete graph.
 */
export const IMPLICIT_DELETE_EDGE_KINDS: readonly ImplicitDeleteEdgeKind[] = [
  { name: 'composite-alarm-rule', compute: (r, c, e) => computeAlarmRuleEdges(r, c, e) },
  {
    name: 'custom-resource-runtime',
    compute: (r, c, e) => computeCustomResourceRuntimeEdges(r, c, e),
  },
  { name: 'nat-held-address', compute: (r, c, e) => computeNatHeldAddressEdges(r, c, e) },
  { name: 'stage-canary', compute: (r, c, e) => computeStageCanaryEdges(r, c, e) },
  { name: 'lambda-vpc-eni', compute: (r, c, e) => computeLambdaVpcEdges(r, c, e) },
  {
    name: 'connect-campaigns',
    compute: (r, c, e) => connectCampaignDeleteEdges(r, cycleSafeEdgeAdder(c, e)),
  },
  { name: 'retained-reference', compute: computeRetainedReferenceEdges },
  {
    name: 'anomaly-band-alarm',
    compute: (r, c, e) => anomalyBandDeleteEdges(r, cycleSafeEdgeAdder(c, e)),
  },
];

/** first -> the ids deleted after it. */
export type DeleteBefore = Map<string, Set<string>>;

function addDeleteBefore(before: DeleteBefore, first: string, then: string): void {
  let set = before.get(first);
  if (!set) before.set(first, (set = new Set()));
  set.add(then);
}

/** Whether `to` is deleted after `from` through `before`'s edges. */
function deletedAfter(before: DeleteBefore, from: string, to: string): boolean {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (id === to) return true;
    for (const next of before.get(id) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/** Every id deleted after `from` through `before`'s edges. */
function reachable(before: DeleteBefore, from: string): Set<string> {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    for (const next of before.get(queue.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/**
 * Adds delete-before edges over `context` (recorded dependencies and
 * `existing`), skipping one that would close a cycle, as `DagBuilder` skips
 * one. The adjacency is built on the first candidate. Type pairs are not in
 * it: a pair edge yields to these (go-to-k/cdkd#7888).
 */
function cycleSafeEdgeAdder(
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): { add: (first: string, then: string) => void; edges: ImplicitDeleteEdge[] } {
  const edges: ImplicitDeleteEdge[] = [];
  let before: DeleteBefore | undefined;
  const buildBefore = (): DeleteBefore => {
    const built: DeleteBefore = new Map();
    for (const [id, r] of Object.entries(context)) {
      if (typeof r !== 'object' || r === null) continue;
      // A dependent is deleted before what it depends on.
      for (const dep of recordedDependencies(r)) addDeleteBefore(built, id, dep);
    }
    for (const edge of existing) addDeleteBefore(built, edge.before, edge.after);
    return built;
  };
  const add = (first: string, then: string): void => {
    if (then === first) return;
    before ??= buildBefore();
    if (before.get(first)?.has(then)) return;
    // `then` already goes before `first`: an edge back would close a cycle.
    if (deletedAfter(before, then, first)) return;
    addDeleteBefore(before, first, then);
    edges.push({ before: first, after: then });
  };
  return { add, edges };
}

/**
 * The type-pair edges of {@link IMPLICIT_DELETE_DEPENDENCIES} among
 * `resources`, ADVISORY (go-to-k/cdkd#7888): a pair orders every resource of
 * one type against every one of another, so where `before` (every edge the
 * delete already holds: recorded dependencies and per-resource edges) already
 * deletes the later one first, the pair edge would close a cycle and is
 * dropped — the recorded order wins, as CloudFormation deletes in reverse
 * template order. Accepted edges are added to `before`, so the pairs never
 * close a cycle among themselves either. Pairs are tried per later resource
 * (table order, then `resources` order), walking its successors once.
 */
export function advisoryTypePairEdges(
  resources: Record<string, Pick<DeleteOrderingResource, 'resourceType'>>,
  before: DeleteBefore
): { edges: ImplicitDeleteEdge[]; dropped: ImplicitDeleteEdge[] } {
  const edges: ImplicitDeleteEdge[] = [];
  const dropped: ImplicitDeleteEdge[] = [];
  const byType = new Map<string, string[]>();
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null || typeof r.resourceType !== 'string') continue;
    const ids = byType.get(r.resourceType) ?? [];
    ids.push(id);
    byType.set(r.resourceType, ids);
  }
  for (const [laterType, earlierTypes] of Object.entries(IMPLICIT_DELETE_DEPENDENCIES)) {
    const later = byType.get(laterType);
    if (!later) continue;
    for (const then of later) {
      // What `then` already goes before, walked once: an accepted edge
      // first -> then leaves it unchanged (it changes only when `then`
      // reaches `first`, the dropped case).
      let after: Set<string> | undefined;
      for (const earlierType of earlierTypes) {
        for (const first of byType.get(earlierType) ?? []) {
          if (first === then || before.get(first)?.has(then)) continue;
          after ??= reachable(before, then);
          if (after.has(first)) {
            dropped.push({ before: first, after: then });
            continue;
          }
          addDeleteBefore(before, first, then);
          edges.push({ before: first, after: then });
        }
      }
    }
  }
  return { edges, dropped };
}

/**
 * A VPC Lambda leaves an ENI in each subnet, bound to each security group,
 * its `VpcConfig` names; AWS detaches it asynchronously after the function is
 * deleted, so that subnet or security group deleted first races the detach
 * ("DependencyViolation"). Each one is deleted after the function
 * (go-to-k/cdkd#7888) — only those: a function without a `VpcConfig` holds no
 * ENI, and a type pair over every function and every subnet / security group
 * contradicted recorded edges (a policy naming the function, under a security
 * group by `node.addDependency`) and made the destroy impossible.
 *
 * A reference the record's `dependencies` carry is already a recorded edge;
 * this adds the ones only a physical id in the record's properties names (a
 * record written without the dependency).
 */
function computeLambdaVpcEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const functions: Array<[string, ReadonlySet<string>]> = [];
  const targets: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (r.resourceType === 'AWS::EC2::Subnet' || r.resourceType === 'AWS::EC2::SecurityGroup') {
      targets.push(id);
    } else {
      const named = lambdaVpcNames(r);
      if (named.size > 0) functions.push([id, named]);
    }
  }
  // No pair, no work: an ordinary delete pays nothing for this.
  if (functions.length === 0 || targets.length === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const [fnId, named] of functions) {
    for (const targetId of targets) {
      if (namesVpcTarget(named, targetId, resources[targetId])) adder.add(fnId, targetId);
    }
  }
  return adder.edges;
}

/**
 * A NAT gateway can still hold an Elastic IP its record no longer names
 * (go-to-k/cdkd#7208): an update that drops an address from a regional NAT
 * gateway's declaration leaves no recorded edge to it, and `ReleaseAddress`
 * refuses an address in use (`InvalidIPAddress.InUse`). So an address no
 * instance claims (`InstanceId` unset) is released after every public NAT
 * gateway being deleted with it. A level-by-level delete gave this order by
 * accident, releasing every dependency-free address last. An edge that would
 * close a cycle (an address already ordered before the gateway) is skipped.
 */
function computeNatHeldAddressEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const natGateways: string[] = [];
  const addresses: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (r.resourceType === 'AWS::EC2::NatGateway') {
      // A private NAT gateway holds no Elastic IP.
      if (r.properties?.['ConnectivityType'] !== 'private') natGateways.push(id);
    } else if (r.resourceType === 'AWS::EC2::EIP') {
      const instanceId: unknown = r.properties?.['InstanceId'];
      if (typeof instanceId !== 'string' || instanceId === '') addresses.push(id);
    }
  }
  // No pair, no work: an ordinary delete pays nothing for this.
  if (natGateways.length === 0 || addresses.length === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const natId of natGateways) {
    for (const addressId of addresses) adder.add(natId, addressId);
  }
  return adder.edges;
}

/** Whether `bag` holds a `CanarySetting` block. */
function hasCanary(bag: Record<string, unknown> | undefined): boolean {
  const canary: unknown = bag?.['CanarySetting'];
  return typeof canary === 'object' && canary !== null && !Array.isArray(canary);
}

/**
 * An API Gateway stage can hold a canary on a deployment its record does not
 * name (go-to-k/cdkd#7784): a template that drops `CanarySetting.DeploymentId`
 * while the block stays keeps the live canary (as CloudFormation does,
 * #7776), and a deploy whose cleanup then fails never re-captures the
 * stage's observed side, so NO recorded value names the deployment. API
 * Gateway refuses to delete a deployment a stage's canary points at ("Active
 * stages with canary settings pointing to this deployment must be moved or
 * deleted"), so a stage holding any canary (declared or observed) is deleted
 * before every deployment of the same REST API in the delete: a stage never
 * has to outlive a deployment, so the over-approximation costs only
 * parallelism. An edge that would close a cycle is skipped.
 */
function computeStageCanaryEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const deployments = new Map<string, string[]>(); // restApiId -> logical ids
  const stages: Array<{ id: string; restApiId: string }> = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    const restApiId: unknown = r.properties?.['RestApiId'];
    if (typeof restApiId !== 'string') continue;
    if (r.resourceType === 'AWS::ApiGateway::Deployment') {
      deployments.set(restApiId, [...(deployments.get(restApiId) ?? []), id]);
    } else if (
      r.resourceType === 'AWS::ApiGateway::Stage' &&
      (hasCanary(r.properties) || hasCanary(r.observedProperties))
    ) {
      stages.push({ id, restApiId });
    }
  }
  // No pair, no work: an ordinary delete pays nothing for this.
  if (stages.length === 0 || deployments.size === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const stage of stages) {
    for (const deploymentId of deployments.get(stage.restApiId) ?? []) {
      adder.add(stage.id, deploymentId);
    }
  }
  return adder.edges;
}

// A bare id is not globally unique. Qualify it by the target type, including
// when comparing with an old physical copy during replacement or destroy.
const typedId = (type: string, id: string): string => `${type}|${id}`;

// CloudWatch Logs returns both logGroupArn and Arn (which adds ":*").
// Canonicalize that suffix only on a complete log group ARN, never a stream.
function canonicalArn(arn: string): string {
  return /^arn:[^:]+:logs:[^:]+:[^:]+:log-group:[^:*]+:\*$/.test(arn) ? arn.slice(0, -2) : arn;
}

function recordedTargetArn(target: DeleteOrderingResource): string | undefined {
  if (target[cleanupTargetArn] !== undefined) return target[cleanupTargetArn];
  const { physicalId, resourceType, attributes } = target;
  if (!attributes || typeof physicalId !== 'string' || physicalId.startsWith('arn:'))
    return undefined;
  // The resource's own Arn or <Type>Arn, never another resource's ARN
  // (e.g. its RoleArn). The same convention as isOwnArnAttribute.
  const type = resourceType.split('::').pop();
  let arn =
    attributes['Arn'] ?? attributes['ARN'] ?? attributes[`${type}Arn`] ?? attributes[`${type}ARN`];
  if (resourceType === 'AWS::Logs::LogGroup' && arn === undefined) {
    // Imports can have only the identity token, <logGroupArn>@<creationTime>.
    const identity = attributes['LogGroupIdentity'];
    if (typeof identity === 'string') arn = /^(.+)@[1-9]\d*$/.exec(identity)?.[1];
  }
  if (typeof arn !== 'string' || !arn.startsWith('arn:')) return undefined;
  const own = canonicalArn(arn);
  switch (resourceType) {
    case 'AWS::Logs::LogGroup':
      return own.endsWith(`:log-group:${physicalId}`) ? own : undefined;
    case 'AWS::KMS::Key':
    case 'AWS::KMS::ReplicaKey':
      return own.endsWith(`:key/${physicalId}`) ? own : undefined;
    case 'AWS::KMS::Alias':
      return own.endsWith(`:${physicalId}`) ? own : undefined;
    default:
      return own;
  }
}

export function projectCleanupTarget(target: DeleteOrderingResource): CleanupTarget {
  const arn = recordedTargetArn(target);
  const scoped = target[cleanupApiTarget] ?? apiGatewayTargetId(target);
  return {
    ...(arn !== undefined && { [cleanupTargetArn]: arn }),
    ...(scoped !== undefined && { [cleanupApiTarget]: scoped }),
  };
}

function targetReferenceKeys(target: DeleteOrderingResource): string[] {
  const id = target.physicalId;
  if (typeof id !== 'string') return [];
  const keys = [typedId(target.resourceType, id)];
  const scoped = target[cleanupApiTarget] ?? apiGatewayTargetId(target);
  if (scoped !== undefined) keys.push(typedId(target.resourceType, scoped));
  const arn = id.startsWith('arn:') ? canonicalArn(id) : recordedTargetArn(target);
  if (arn !== undefined) {
    keys.push(arn);
    if (arn !== id) keys.push(typedId(target.resourceType, arn));
  }
  return keys;
}

export function namesRetainedTarget(
  references: ReadonlySet<string>,
  target: DeleteOrderingResource
): boolean {
  return references.size > 0 && targetReferenceKeys(target).some((key) => references.has(key));
}

// Id lists kept on removal (#8543, #8040 batches 11 and 13). The holder is deleted first.
const SG: readonly [string, RegExp] = ['AWS::EC2::SecurityGroup', /^sg-[a-f0-9]+$/];
const SUBNET: readonly [string, RegExp] = ['AWS::EC2::Subnet', /^subnet-[a-f0-9]+$/];
const CERT: readonly [string, RegExp] = ['AWS::Transfer::Certificate', /^cert-[a-f0-9]+$/];
const RETAINED_ID_LISTS = new Map<string, ReadonlyMap<string, readonly [string, RegExp]>>([
  ['AWS::DocDB::DBCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::ElastiCache::CacheCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::MemoryDB::Cluster', new Map([['SecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxy', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxyEndpoint', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::SageMaker::Domain', new Map([['SubnetIds', SUBNET]])],
  ['AWS::Transfer::Profile', new Map([['CertificateIds', CERT]])],
]);

/** Only measured id properties identifying a stack resource. Keep ARNs
 * intact: extracting an id could select another account's or region's key. */
function addRetainedId(
  result: Set<string>,
  resource: DeleteOrderingResource,
  key: string,
  value: unknown
): void {
  const list = RETAINED_ID_LISTS.get(resource.resourceType)?.get(key);
  if (list) {
    for (const id of Array.isArray(value) ? value : [value]) {
      if (typeof id === 'string' && list[1].test(id)) result.add(typedId(list[0], id));
    }
    return;
  }
  if (typeof value !== 'string') return;
  switch (`${resource.resourceType}.${key}`) {
    case 'AWS::EC2::VPNConnection.TransitGatewayId':
      if (/^tgw-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::TransitGateway', value));
      break;
    case 'AWS::EC2::VPNConnection.VpnGatewayId':
      if (/^vgw-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::VPNGateway', value));
      break;
    case 'AWS::NetworkManager::Device.SiteId': {
      const network =
        resource.observedProperties?.['GlobalNetworkId'] ??
        resource.properties?.['GlobalNetworkId'];
      if (
        typeof network === 'string' &&
        /^global-network-[a-f0-9]+$/.test(network) &&
        /^site-[a-f0-9]+$/.test(value)
      ) {
        result.add(typedId('AWS::NetworkManager::Site', `${network}|${value}`));
      }
      break;
    }
    // #8040 batch 10: kept on removal by both engines. A route table naming its
    // gateway by Ref already orders the other way, so the cycle-safe adder
    // drops this edge; it applies when the gateway is named by a literal id.
    case 'AWS::EC2::TransitGateway.AssociationDefaultRouteTableId':
    case 'AWS::EC2::TransitGateway.PropagationDefaultRouteTableId':
      if (/^tgw-rtb-[a-f0-9]+$/.test(value)) {
        result.add(typedId('AWS::EC2::TransitGatewayRouteTable', value));
      }
      break;
    case 'AWS::ApiGateway::Stage.ClientCertificateId':
    case 'AWS::ApiGatewayV2::Stage.ClientCertificateId':
      if (/^[a-z0-9]+$/.test(value))
        result.add(typedId('AWS::ApiGateway::ClientCertificate', value));
      break;
    // A WebSocket API links through a REST API VPC link, an HTTP API through its own.
    case 'AWS::ApiGatewayV2::Integration.ConnectionId':
      if (/^[a-z0-9]+$/.test(value)) {
        result.add(typedId('AWS::ApiGateway::VpcLink', value));
        result.add(typedId('AWS::ApiGatewayV2::VpcLink', value));
      }
      break;
    case 'AWS::EC2::Instance.HostId':
      if (/^h-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::Host', value));
      break;
    case 'AWS::KinesisVideo::Stream.KmsKeyId':
    case 'AWS::Logs::LogAnomalyDetector.KmsKeyId':
    case 'AWS::RDS::DBCluster.PerformanceInsightsKmsKeyId':
    case 'AWS::RDS::DBInstance.PerformanceInsightsKMSKeyId':
    case 'AWS::RedshiftServerless::Namespace.KmsKeyId':
    case 'AWS::SecretsManager::Secret.KmsKeyId':
      if (
        /^(?:arn:[^:]+:kms:[^:]+:[^:]+:key\/)?(?:mrk-[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
          value
        )
      ) {
        result.add(typedId('AWS::KMS::Key', value));
        result.add(typedId('AWS::KMS::ReplicaKey', value));
      } else if (/^(?:arn:[^:]+:kms:[^:]+:[^:]+:)?alias\/[a-zA-Z0-9/_-]+$/.test(value)) {
        result.add(typedId('AWS::KMS::Alias', value));
      }
      break;
  }
}

/**
 * Recover only measured references AWS still reports after removal (#8260).
 * A declared field may have moved since the observation.
 */
export function retainedReferences(resource: DeleteOrderingResource): ReadonlySet<string> {
  const result = new Set<string>();
  const observed = resource.observedProperties;
  if (!observed) return result;
  const measured = cc.CC_TOP_LEVEL_REMOVALS.get(resource.resourceType);
  if (!measured) return result;
  for (const [key, row] of Object.entries(measured)) {
    if (
      row.verdict !== 'kept-cfn-parity' ||
      (Object.hasOwn(resource.properties ?? {}, key) &&
        cc.declaresCcProperty(resource.properties?.[key])) ||
      !Object.hasOwn(observed, key)
    ) {
      continue;
    }
    const value = observed[key];
    const child = retainedApiGatewayChild(resource, key, value);
    if (child) {
      result.add(typedId(...child));
      continue;
    }
    if (/ids?$/i.test(key)) {
      addRetainedId(result, resource, key, value);
      continue;
    }
    if (!/arn(?:s|list)?$/i.test(key)) continue;
    for (const arn of Array.isArray(value) ? value : [value]) {
      if (typeof arn !== 'string' || !arn.startsWith('arn:')) continue;
      if (resource.resourceType === 'AWS::Logs::LogAnomalyDetector' && key === 'LogGroupArnList') {
        result.add(typedId('AWS::Logs::LogGroup', canonicalArn(arn)));
      } else {
        result.add(canonicalArn(arn));
      }
    }
  }
  return result;
}

/** Match a specific copy being deleted, including an old copy after replacement. */
export function computeRetainedReferenceEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource> = resources,
  existing: readonly ImplicitDeleteEdge[] = []
): ImplicitDeleteEdge[] {
  const holders = new Map<string, string[]>();
  for (const [id, resource] of Object.entries(resources)) {
    if (typeof resource !== 'object' || resource === null) continue;
    const references = resource[cleanupRetainedRefs] ?? retainedReferences(resource);
    for (const reference of references) {
      const ids = holders.get(reference);
      if (ids) ids.push(id);
      else holders.set(reference, [id]);
    }
  }
  if (holders.size === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const [id, resource] of Object.entries(resources)) {
    if (typeof resource?.physicalId !== 'string') continue;
    for (const key of targetReferenceKeys(resource)) {
      for (const holder of holders.get(key) ?? []) adder.add(holder, id);
    }
  }
  return adder.edges;
}

function computeAlarmRuleEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  // Cycle-safe like the other kinds (go-to-k/cdkd#7888): an alarm a recorded
  // dependency puts under the composite naming it keeps the recorded order.
  const adder = cycleSafeEdgeAdder(context, existing);

  // Index alarm resources (metric + composite) by the name a CompositeAlarm's
  // AlarmRule would reference them by: their AlarmName property if set, else
  // their physical id (CloudWatch alarm physical id IS the alarm name).
  const alarmTypes = new Set(['AWS::CloudWatch::Alarm', 'AWS::CloudWatch::CompositeAlarm']);
  // A name can be held by more than one record (an old copy beside its
  // replacement), so each name maps to every record holding it.
  const nameToLogicalIds = new Map<string, string[]>();
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!alarmTypes.has(resource.resourceType)) continue;
    const alarmName =
      typeof resource.properties?.['AlarmName'] === 'string'
        ? (resource.properties['AlarmName'] as string)
        : resource.physicalId;
    if (alarmName)
      nameToLogicalIds.set(alarmName, [...(nameToLogicalIds.get(alarmName) ?? []), logicalId]);
  }

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.resourceType !== 'AWS::CloudWatch::CompositeAlarm') continue;
    const alarmRule = resource.properties?.['AlarmRule'];
    if (typeof alarmRule !== 'string') continue;

    for (const referencedName of extractReferencedAlarmNames(alarmRule)) {
      // Skip names we can't resolve to a same-stack resource and skip a
      // self-reference (a composite alarm cannot reference itself, but guard
      // against it so we never emit a self-cycle).
      for (const referencedLogicalId of nameToLogicalIds.get(referencedName) ?? []) {
        if (referencedLogicalId === logicalId) continue;
        // The composite (logicalId) must be deleted BEFORE the referenced alarm.
        adder.add(logicalId, referencedLogicalId);
      }
    }
  }

  return adder.edges;
}

/** What a custom resource's handler can run as, followed from the resource. */
const HANDLER_TYPES: ReadonlySet<string> = new Set([
  'AWS::Lambda::Function',
  'AWS::Lambda::Alias',
  'AWS::Lambda::Version',
  'AWS::StepFunctions::StateMachine',
]);

/**
 * The network path a VPC handler reaches AWS through (go-to-k/cdkd#7208): the
 * handler's `Delete` answers through S3 and calls the service it manages, so
 * an endpoint, a NAT gateway, a route or an egress rule deleted from under it
 * times the call out. Nothing in the template references these from the
 * handler, so no recorded dependency orders them.
 */
const HANDLER_NETWORK_PATH_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::NatGateway',
  'AWS::EC2::Route',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::EgressOnlyInternetGateway',
  'AWS::EC2::SecurityGroupEgress',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::TransitGatewayAttachment',
  'AWS::EC2::TransitGatewayVpcAttachment',
  'AWS::EC2::TransitGatewayRoute',
  'AWS::EC2::TransitGatewayRouteTableAssociation',
  'AWS::EC2::TransitGatewayRouteTablePropagation',
  'AWS::EC2::VPCDHCPOptionsAssociation',
  'AWS::EC2::VPCPeeringConnection',
  'AWS::EC2::GatewayRouteTableAssociation',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::EC2::CarrierGateway',
  'AWS::NetworkFirewall::Firewall',
  'AWS::Route53Resolver::ResolverRuleAssociation',
]);

function isVpcHandler(
  handler: DeleteOrderingResource,
  own: (id: string) => DeleteOrderingResource | undefined
): boolean {
  if (handler.resourceType !== 'AWS::Lambda::Function') return false;
  const vpcConfig: unknown = handler.properties?.['VpcConfig'];
  if (typeof vpcConfig === 'object' && vpcConfig !== null) {
    const subnets: unknown = (vpcConfig as Record<string, unknown>)['SubnetIds'];
    if (Array.isArray(subnets) && subnets.length > 0) return true;
  }
  return recordedDependencies(handler).some((d) => own(d)?.resourceType === 'AWS::EC2::Subnet');
}

/**
 * A custom resource's handler runs during its `Delete`, so what it runs on
 * goes after it (go-to-k/cdkd#7208): every IAM policy on the role of a
 * handler the resource reaches (its ServiceToken Lambda, and through a
 * provider framework the Lambdas and state machines it invokes), and, when a
 * handler runs in a VPC, every network-path resource
 * ({@link HANDLER_NETWORK_PATH_TYPES}) of that VPC. A level-by-level delete
 * gave this order by accident; an event-driven one deletes such a resource at
 * once.
 *
 * A resource's VPC is the stack's `AWS::EC2::VPC` records its recorded
 * dependencies reach (an internet gateway's, through the attachments naming
 * it). One reaching none (a route into an imported VPC) may be on any
 * handler's path, so it waits for every VPC handler's custom resource. The
 * scope keeps another VPC's NAT gateway from waiting on the custom resource,
 * and a failed custom resource's delete (go-to-k/cdkd#5670) from keeping it.
 */
function computeCustomResourceRuntimeEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const own = (bag: Record<string, DeleteOrderingResource>, id: string) =>
    Object.prototype.hasOwnProperty.call(bag, id) && typeof bag[id] === 'object' && bag[id] !== null
      ? bag[id]
      : undefined;
  const inContext = (id: string) => own(context, id);

  const customResources = Object.entries(resources).filter(
    ([, r]) => typeof r === 'object' && r !== null && isCustomResourceType(r.resourceType)
  );
  // No custom resource, no work: an ordinary delete pays nothing for this.
  if (customResources.length === 0) return [];

  // roleId -> the participating policies attached to it.
  const policiesOfRole = new Map<string, string[]>();
  const networkPath: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (HANDLER_NETWORK_PATH_TYPES.has(r.resourceType)) networkPath.push(id);
    if (!IAM_ROLE_POLICY_TYPES.has(r.resourceType)) continue;
    for (const roleId of recordedDependencies(r)) {
      if (inContext(roleId)?.resourceType !== 'AWS::IAM::Role') continue;
      const list = policiesOfRole.get(roleId) ?? [];
      list.push(id);
      policiesOfRole.set(roleId, list);
    }
  }
  if (policiesOfRole.size === 0 && networkPath.length === 0) return [];

  const { add: addEdge, edges } = cycleSafeEdgeAdder(context, existing);

  // The stack VPCs each resource's dependencies reach, memoized.
  const vpcsOfMemo = new Map<string, ReadonlySet<string>>();
  const vpcsOf = (start: string): ReadonlySet<string> => {
    const cached = vpcsOfMemo.get(start);
    if (cached) return cached;
    const vpcs = new Set<string>();
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const id = queue.pop()!;
      const r = inContext(id);
      if (r?.resourceType === 'AWS::EC2::VPC') {
        vpcs.add(id);
        continue;
      }
      for (const dep of recordedDependencies(r)) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    vpcsOfMemo.set(start, vpcs);
    return vpcs;
  };
  const targetVpcs = (id: string): ReadonlySet<string> => {
    const vpcs = vpcsOf(id);
    if (vpcs.size > 0 || inContext(id)?.resourceType !== 'AWS::EC2::InternetGateway') return vpcs;
    // An internet gateway names no VPC; the attachments naming it do.
    const viaAttachments = new Set<string>();
    for (const [otherId, other] of Object.entries(context)) {
      if (typeof other !== 'object' || other === null) continue;
      if (other.resourceType !== 'AWS::EC2::VPCGatewayAttachment') continue;
      if (!recordedDependencies(other).includes(id)) continue;
      for (const vpc of vpcsOf(otherId)) viaAttachments.add(vpc);
    }
    return viaAttachments;
  };

  for (const [crId, cr] of customResources) {
    // The handlers the resource reaches, through handler types only.
    const handlers = new Set<string>();
    const queue = recordedDependencies(cr).filter((d) =>
      HANDLER_TYPES.has(inContext(d)?.resourceType ?? '')
    );
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (handlers.has(id)) continue;
      handlers.add(id);
      for (const dep of recordedDependencies(inContext(id))) {
        if (HANDLER_TYPES.has(inContext(dep)?.resourceType ?? '')) queue.push(dep);
      }
    }
    let inVpc = false;
    const handlerVpcs = new Set<string>();
    for (const handlerId of handlers) {
      const handler = inContext(handlerId)!;
      if (isVpcHandler(handler, inContext)) {
        inVpc = true;
        // From its VpcConfig's subnets and security groups only: another
        // dependency (an environment Ref) can name a resource in another VPC.
        for (const dep of recordedDependencies(handler)) {
          const type = inContext(dep)?.resourceType;
          if (type !== 'AWS::EC2::Subnet' && type !== 'AWS::EC2::SecurityGroup') continue;
          for (const vpc of vpcsOf(dep)) handlerVpcs.add(vpc);
        }
      }
      for (const roleId of recordedDependencies(handler)) {
        for (const policyId of policiesOfRole.get(roleId) ?? []) addEdge(crId, policyId);
      }
    }
    if (!inVpc) continue;
    for (const targetId of networkPath) {
      const vpcs = targetVpcs(targetId);
      if (vpcs.size === 0 || [...vpcs].some((vpc) => handlerVpcs.has(vpc))) {
        addEdge(crId, targetId);
      }
    }
  }
  return edges;
}
