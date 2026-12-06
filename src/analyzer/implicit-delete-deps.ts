/**
 * Type-based implicit deletion dependency rules.
 *
 * CloudFormation expresses creation order via Ref / Fn::GetAtt / DependsOn.
 * For deletion, AWS additionally enforces ordering rules that aren't visible
 * in those references — for example, an InternetGateway can't be deleted
 * while it's still attached to a VPC, even though the attachment Ref's the
 * IGW (not the other way around). This module centralizes those type-based
 * rules so that both the deploy engine (DELETE phase) and the destroy
 * command apply the same ordering.
 *
 * Each entry maps `KEY` → list of types that must be deleted BEFORE the
 * KEY type. Reading example:
 *
 *   'AWS::EC2::Subnet': ['AWS::Lambda::Function']
 *
 * = "every Subnet in this stack must be deleted AFTER every Lambda in
 *    this stack" — required because Lambda's VpcConfig leaves an ENI in
 *    the subnet for some time after the function is deleted, and tearing
 *    the subnet down first triggers a DependencyViolation.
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

  // Subnet must be deleted AFTER any Lambda that may still hold an ENI
  // in it. Lambda DELETE returns immediately but the ENI is detached
  // asynchronously by AWS, so deleting the Subnet first races the detach
  // and yields "DependencyViolation".
  'AWS::EC2::Subnet': ['AWS::EC2::SubnetRouteTableAssociation', 'AWS::Lambda::Function'],

  // RouteTable must be deleted AFTER Route and Association
  'AWS::EC2::RouteTable': ['AWS::EC2::Route', 'AWS::EC2::SubnetRouteTableAssociation'],

  // SecurityGroup must be deleted AFTER any Lambda whose ENI is bound
  // to it (same ENI-detach race as Subnet above).
  'AWS::EC2::SecurityGroup': [
    'AWS::EC2::SecurityGroupIngress',
    'AWS::EC2::SecurityGroupEgress',
    'AWS::Lambda::Function',
  ],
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

/**
 * A resource as seen by the delete-ordering computation. Both the deploy DELETE
 * phase (`StackState.resources[id]`) and the standalone destroy command shape
 * carry these fields, so this is the common subset both call sites can pass.
 */
export interface DeleteOrderingResource {
  resourceType: string;
  physicalId?: string;
  properties?: Record<string, unknown>;
  /** What cdkd last read from AWS, when the record holds it. */
  observedProperties?: Record<string, unknown>;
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
 * Ref / Fn::GetAtt edges or from the type-pair {@link IMPLICIT_DELETE_DEPENDENCIES}
 * table.
 *
 * Currently this synthesizes edges for `AWS::CloudWatch::CompositeAlarm`: a
 * composite alarm references its child alarms (metric `AWS::CloudWatch::Alarm`
 * or other composite alarms) by NAME inside its `AlarmRule` string. Because the
 * reference is a plain string (no `Ref` / `Fn::GetAtt`), cdkd's DAG sees no
 * dependency edge, so without this the metric alarm can be scheduled for
 * deletion while the composite still exists — and CloudWatch rejects that with
 * `Cannot delete <alarm> as there are composite alarm(s) depending on it.`
 * We therefore emit an edge making the composite alarm delete BEFORE every
 * alarm its `AlarmRule` references (handling composite-of-composite too).
 *
 * It also deletes a custom resource BEFORE what its handler runs on
 * (go-to-k/cdkd#7208): each IAM policy on a handler's role (the delete-side
 * mirror of `DagBuilder`'s custom-resource policy edge) and, for a handler in a
 * VPC, the stack's network path. The recorded `dependencies` carry the chain
 * (custom resource -> Lambda -> role <- policy), since a record's properties
 * hold resolved values and no `Ref`. An edge that would close a cycle is
 * skipped, as `DagBuilder` skips one, so the delete graph stays acyclic.
 *
 * @param resources logical id -> resource (the subset of resources participating
 *   in the delete). Only entries whose logical id is a key in this record are
 *   considered as edge endpoints.
 * @param context every record of the stack, for the custom resource's chain
 *   through records outside `resources` (a Lambda the delete keeps). Defaults to
 *   `resources`.
 */
export function computeImplicitDeleteEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource> = resources
): ImplicitDeleteEdge[] {
  const edges = computeAlarmRuleEdges(resources);
  edges.push(...computeCustomResourceRuntimeEdges(resources, context, edges));
  edges.push(...computeNatHeldAddressEdges(resources, context, edges));
  edges.push(...computeStageCanaryEdges(resources, context, edges));
  return edges;
}

/**
 * Adds delete-before edges over `context` (recorded dependencies, type pairs
 * and `existing`), skipping one that would close a cycle, as `DagBuilder`
 * skips one. The adjacency is built on the first candidate.
 */
function cycleSafeEdgeAdder(
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): { add: (first: string, then: string) => void; edges: ImplicitDeleteEdge[] } {
  const edges: ImplicitDeleteEdge[] = [];
  let before: Map<string, Set<string>> | undefined;
  const addBefore = (first: string, then: string): void => {
    let set = before!.get(first);
    if (!set) before!.set(first, (set = new Set()));
    set.add(then);
  };
  const buildBefore = (): void => {
    before = new Map();
    const byType = new Map<string, string[]>();
    for (const [id, r] of Object.entries(context)) {
      if (typeof r !== 'object' || r === null) continue;
      // A dependent is deleted before what it depends on.
      for (const dep of recordedDependencies(r)) addBefore(id, dep);
      const ids = byType.get(r.resourceType) ?? [];
      ids.push(id);
      byType.set(r.resourceType, ids);
    }
    for (const [type, ids] of byType) {
      for (const earlierType of typesDeletedBefore(type)) {
        for (const earlier of byType.get(earlierType) ?? []) {
          for (const id of ids) addBefore(earlier, id);
        }
      }
    }
    for (const edge of existing) addBefore(edge.before, edge.after);
  };
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (id === to) return true;
      for (const next of before!.get(id) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };
  const add = (first: string, then: string): void => {
    if (then === first) return;
    if (before === undefined) buildBefore();
    if (before!.get(first)?.has(then)) return;
    // `then` already goes before `first`: an edge back would close a cycle.
    if (reaches(then, first)) return;
    addBefore(first, then);
    edges.push({ before: first, after: then });
  };
  return { add, edges };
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

/** A string `CanarySetting.DeploymentId` of `bag`, if any. */
function canaryDeploymentId(bag: Record<string, unknown> | undefined): string | undefined {
  const canary: unknown = bag?.['CanarySetting'];
  if (typeof canary !== 'object' || canary === null || Array.isArray(canary)) return undefined;
  const id: unknown = (canary as Record<string, unknown>)['DeploymentId'];
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * An API Gateway stage can hold a canary on a deployment its record no longer
 * names (go-to-k/cdkd#7784): a template that drops `CanarySetting.DeploymentId`
 * while the block stays keeps the live canary (as CloudFormation does,
 * #7776), so only the record's OBSERVED side names the deployment, and no
 * recorded dependency orders the two. API Gateway refuses to delete a
 * deployment a stage's canary points at ("Active stages with canary settings
 * pointing to this deployment must be moved or deleted"), so a stage is
 * deleted before every deployment of the same REST API that its declared or
 * observed canary names. An edge that would close a cycle is skipped.
 */
function computeStageCanaryEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const deployments = new Map<string, string[]>(); // `<restApiId> <deploymentId>` -> logical ids
  const stages: Array<{ id: string; keys: string[] }> = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    const restApiId: unknown = r.properties?.['RestApiId'];
    if (typeof restApiId !== 'string') continue;
    if (r.resourceType === 'AWS::ApiGateway::Deployment') {
      if (typeof r.physicalId !== 'string') continue;
      const key = `${restApiId} ${r.physicalId}`;
      deployments.set(key, [...(deployments.get(key) ?? []), id]);
    } else if (r.resourceType === 'AWS::ApiGateway::Stage') {
      const ids = new Set(
        [canaryDeploymentId(r.properties), canaryDeploymentId(r.observedProperties)].filter(
          (d): d is string => d !== undefined
        )
      );
      if (ids.size > 0) stages.push({ id, keys: [...ids].map((d) => `${restApiId} ${d}`) });
    }
  }
  // No pair, no work: an ordinary delete pays nothing for this.
  if (stages.length === 0 || deployments.size === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const stage of stages) {
    for (const key of stage.keys) {
      for (const deploymentId of deployments.get(key) ?? []) adder.add(stage.id, deploymentId);
    }
  }
  return adder.edges;
}

function computeAlarmRuleEdges(
  resources: Record<string, DeleteOrderingResource>
): ImplicitDeleteEdge[] {
  const edges: ImplicitDeleteEdge[] = [];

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
        edges.push({ before: logicalId, after: referencedLogicalId });
      }
    }
  }

  return edges;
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
