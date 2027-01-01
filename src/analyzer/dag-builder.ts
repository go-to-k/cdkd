import graphlib from 'graphlib';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { TemplateParser } from './template-parser.js';
import { literalUsersOfAccessKey } from './access-key-user-edge.js';
import { movedAttrReaderEdges } from './moved-attr-reader-edges.js';
import { extractLambdaVpcDeleteDeps } from './lambda-vpc-deps.js';
import { poolDefaultEdges } from './pool-default-edges.js';
import { defensiveDependsOnToSkip } from './cdk-defensive-deps.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { DependencyError } from '../utils/error-handler.js';
import { splitGetAttStringForm } from '../deployment/secret-redaction.js';
import { takenFnIfArms } from '../deployment/recreate-target-readers.js';

const { Graph, alg } = graphlib;
type GraphType = graphlib.Graph;

const IAM_ROLE_POLICY_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::ManagedPolicy',
]);

/**
 * AWS checks these types' role permissions at create (a Pipe fails if the grant lags), so they
 * wait for the role's policies.
 */
const ROLE_POLICY_DEPENDENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['AWS::Pipes::Pipe', 'RoleArn'],
]);

export interface DagBuilderOptions {
  relaxCdkVpcDefensiveDeps?: boolean;
  updatePolicyReferences?: boolean;
  /** Log at debug only: a preview builds the graph just to learn whether it is acyclic. */
  quiet?: boolean;
}

function runsCodeDuringDeploy(type: string | undefined): boolean {
  return (
    type === 'AWS::CloudFormation::CustomResource' ||
    type === 'AWS::CloudFormation::Stack' ||
    (typeof type === 'string' && type.startsWith('Custom::'))
  );
}

export class DagBuilder {
  private logger = getLogger().child('DagBuilder');
  private parser = new TemplateParser();
  private options: DagBuilderOptions;

  constructor(options: DagBuilderOptions = {}) {
    this.options = options;
    if (options.quiet === true) {
      const debug = this.logger.debug.bind(this.logger);
      this.logger = Object.assign(Object.create(this.logger) as typeof this.logger, {
        info: debug,
        warn: debug,
      });
    }
  }

  private graphDependencies(resource: TemplateResource): Set<string> {
    const dependencies = this.parser.extractDependencies(resource);
    if (this.options.updatePolicyReferences === true && resource.Type === 'AWS::Lambda::Alias') {
      const aliasPolicy = (resource.UpdatePolicy as Record<string, unknown> | undefined)?.[
        'CodeDeployLambdaAliasUpdate'
      ];
      if (aliasPolicy !== undefined) {
        for (const ref of this.parser.extractReferences(aliasPolicy)) dependencies.add(ref);
      }
    }
    return dependencies;
  }

  buildGraph(
    template: CloudFormationTemplate,
    source?: {
      declaredResources: CloudFormationTemplate['Resources'];
      conditions: Readonly<Record<string, boolean>>;
    }
  ): GraphType {
    const graph = new Graph({ directed: true });

    this.logger.debug('Building dependency graph...');

    const resourceIds = this.parser.getResourceIds(template);
    resourceIds.forEach((logicalId) => {
      const resource = this.parser.getResource(template, logicalId);
      graph.setNode(logicalId, resource);
      const typeText = resource?.Type == null ? '<no Type>' : displayIdent(resource.Type);
      this.logger.debug(`Added node: ${displayIdent(logicalId)} (${typeText})`);
    });

    this.logger.debug(`Total nodes: ${resourceIds.length}`);

    const parameterNames = new Set(Object.keys(template.Parameters ?? {}));

    let edgeCount = 0;
    let relaxedEdgeCount = 0;
    let keptEdgeCount = 0;
    const relaxable: Array<{ from: string; to: string }> = [];
    for (const logicalId of resourceIds) {
      const resource = this.parser.getResource(template, logicalId);
      if (!resource) {
        continue;
      }

      const dependencies = this.graphDependencies(resource);
      let selected: Set<string> | undefined;
      const skip = this.options.relaxCdkVpcDefensiveDeps
        ? defensiveDependsOnToSkip(resource, template)
        : null;

      for (const depId of dependencies) {
        if (skip?.has(depId) && graph.hasNode(depId)) {
          relaxable.push({ from: depId, to: logicalId });
          continue;
        }
        if (graph.hasNode(depId)) {
          graph.setEdge(depId, logicalId);
          edgeCount++;
          this.logger.debug(`Added edge from ${displayIdent(depId)} to ${displayIdent(logicalId)}`);
        } else if (parameterNames.has(depId)) {
          this.logger.debug(
            `Skipped Parameter reference from ${displayIdent(logicalId)} to ${displayIdent(depId)}`
          );
        } else {
          if (source && Object.hasOwn(source.declaredResources, depId)) {
            selected ??= this.graphDependencies(
              takenFnIfArms(resource, source.conditions) as TemplateResource
            );
            if (!selected.has(depId)) continue;
          }
          // Template ids are unvalidated JSON strings and can carry terminal escapes: sanitize
          // before logging.
          this.logger.warn(
            `Resource ${displayIdent(logicalId)} depends on ${displayIdent(depId)}, but ` +
              `${displayIdent(depId)} not found in template`
          );
        }
      }
    }
    // Edges upstream of custom resources or nested stacks stay (their code may need the route).
    // Must run before implicit edges are added.
    if (relaxable.length > 0) {
      for (const { from, to } of relaxable) graph.setEdge(from, to);
      const upstreamOfCode = new Set<string>();
      for (const id of resourceIds) {
        if (!runsCodeDuringDeploy(this.parser.getResource(template, id)?.Type)) continue;
        for (const dep of this.getAllDependencies(graph, id)) upstreamOfCode.add(dep);
      }
      for (const { from, to } of relaxable) {
        if (upstreamOfCode.has(to)) {
          keptEdgeCount++;
          edgeCount++;
          this.logger.debug(
            safeMsg`Kept CDK-defensive DependsOn edge from ${from} to ${to}: ${to} is upstream of a custom resource or nested stack`
          );
          continue;
        }
        graph.removeEdge(from, to);
        relaxedEdgeCount++;
        this.logger.debug(
          `Skipped CDK-defensive DependsOn edge from ${displayIdent(from)} to ${displayIdent(to)} (default; opt out with --no-aggressive-vpc-parallel)`
        );
      }
    }
    if (relaxedEdgeCount > 0) {
      this.logger.info(
        `[DagBuilder] Relaxed ${relaxedEdgeCount} CDK-defensive DependsOn edge(s) (default; opt out with --no-aggressive-vpc-parallel)`
      );
    }
    if (keptEdgeCount > 0) {
      this.logger.debug(
        safeMsg`[DagBuilder] Kept ${keptEdgeCount} CDK-defensive DependsOn edge(s) upstream of a custom resource or nested stack`
      );
    }

    this.logger.debug(`Dependency graph built: ${resourceIds.length} nodes, ${edgeCount} edges`);

    edgeCount += this.addCustomResourcePolicyEdges(graph, template);

    edgeCount += this.addLambdaVpcEdges(graph, template);

    edgeCount += this.addWaitConditionSignallerEdges(graph, template);

    edgeCount += this.addAccessKeyUserEdges(graph, template);

    edgeCount += this.addPoolDefaultEdges(graph, template);

    // Last: an implicit edge added later could close a cycle this one was checked against.
    edgeCount += this.addMovedAttrReaderEdges(graph, template);

    if (!alg.isAcyclic(graph)) {
      const cycles = this.findCycles(graph);
      throw new DependencyError(
        `Circular dependency detected in template. Cycles: ${cycles
          .map((c) => c.map((n) => displayIdent(n)).join(' then '))
          .join(', and ')}`
      );
    }

    return graph;
  }

  getExecutionLevels(graph: GraphType): string[][] {
    const levels: string[][] = [];
    const graphCopy = new Graph({ directed: true });

    graph.nodes().forEach((node: string) => {
      graphCopy.setNode(node, graph.node(node));
    });
    graph.edges().forEach((edge: graphlib.Edge) => {
      graphCopy.setEdge(edge.v, edge.w);
    });

    this.logger.debug('Computing execution levels...');

    let levelNum = 0;
    while (graphCopy.nodeCount() > 0) {
      const readyNodes = graphCopy.nodes().filter((node) => {
        const predecessors = graphCopy.predecessors(node);
        return !predecessors || predecessors.length === 0;
      });

      if (readyNodes.length === 0) {
        const remaining = graphCopy.nodes();
        throw new DependencyError(
          `Circular dependency detected. Remaining nodes: ${remaining
            .map((n) => displayIdent(n))
            .join(', ')}`
        );
      }

      this.logger.debug(
        `Level ${levelNum}: ${readyNodes.length} resources - ${readyNodes
          .map((n) => displayIdent(n))
          .join(', ')}`
      );
      levels.push(readyNodes);

      readyNodes.forEach((node) => {
        graphCopy.removeNode(node);
      });

      levelNum++;
    }

    this.logger.debug(`Execution levels computed: ${levels.length} levels`);

    return levels;
  }

  private findCycles(graph: GraphType): string[][] {
    const cycles: string[][] = [];
    const visited = new Set<string>();
    const recursionStack = new Set<string>();
    const path: string[] = [];

    const dfs = (node: string): boolean => {
      visited.add(node);
      recursionStack.add(node);
      path.push(node);

      const successors = graph.successors(node) || [];

      for (const successor of successors) {
        if (!visited.has(successor)) {
          if (dfs(successor)) {
            return true;
          }
        } else if (recursionStack.has(successor)) {
          const cycleStart = path.indexOf(successor);
          const cycle = path.slice(cycleStart);
          cycle.push(successor);
          cycles.push(cycle);
          return true;
        }
      }

      path.pop();
      recursionStack.delete(node);
      return false;
    };

    for (const node of graph.nodes()) {
      if (!visited.has(node)) {
        dfs(node);
      }
    }

    return cycles;
  }

  getAllDependencies(graph: GraphType, logicalId: string): Set<string> {
    const dependencies = new Set<string>();

    const visit = (node: string) => {
      const predecessors = graph.predecessors(node) || [];
      predecessors.forEach((pred: string) => {
        if (!dependencies.has(pred)) {
          dependencies.add(pred);
          visit(pred);
        }
      });
    };

    visit(logicalId);
    return dependencies;
  }

  getAllDependents(graph: GraphType, logicalId: string): Set<string> {
    const dependents = new Set<string>();

    const visit = (node: string) => {
      const successors = graph.successors(node) || [];
      successors.forEach((succ: string) => {
        if (!dependents.has(succ)) {
          dependents.add(succ);
          visit(succ);
        }
      });
    };

    visit(logicalId);
    return dependents;
  }

  getDirectDependencies(graph: GraphType, logicalId: string): string[] {
    return graph.predecessors(logicalId) || [];
  }

  getDirectDependents(graph: GraphType, logicalId: string): string[] {
    return graph.successors(logicalId) || [];
  }

  dependsOn(graph: GraphType, resourceA: string, resourceB: string): boolean {
    const deps = this.getAllDependencies(graph, resourceA);
    return deps.has(resourceB);
  }

  /**
   * Without this edge a waiting WaitCondition can hold the `--concurrency` slot its signaller
   * needs; over-approximating only delays.
   */
  private addWaitConditionSignallerEdges(
    graph: GraphType,
    template: CloudFormationTemplate
  ): number {
    const resourceIds = this.parser.getResourceIds(template);
    const waits: { id: string; handleId: string }[] = [];
    for (const id of resourceIds) {
      const resource = this.parser.getResource(template, id);
      if (resource?.Type !== 'AWS::CloudFormation::WaitCondition') continue;
      const handleId = this.extractLogicalIdFromReference((resource.Properties ?? {})['Handle']);
      if (handleId !== undefined) waits.push({ id, handleId });
    }
    if (waits.length === 0) return 0;

    let added = 0;
    for (const wait of waits) {
      if (!graph.hasNode(wait.handleId)) continue;
      const signallers = this.getAllDependents(graph, wait.handleId);
      const downstream = this.getAllDependents(graph, wait.id);
      for (const id of signallers) {
        if (id === wait.id) continue;
        if (graph.hasEdge(id, wait.id)) continue;
        if (downstream.has(id)) {
          this.logger.debug(
            safeMsg`Skipped implicit edge (wait condition signaller) from ${displayIdent(id)} to ${displayIdent(wait.id)}: it would close a cycle, the resource already runs after the wait`
          );
          continue;
        }
        graph.setEdge(id, wait.id);
        added++;
        this.logger.debug(
          safeMsg`Added implicit edge (wait condition signaller) from ${displayIdent(id)} to ${displayIdent(wait.id)}`
        );
      }
    }
    return added;
  }

  private addAccessKeyUserEdges(graph: GraphType, template: CloudFormationTemplate): number {
    let added = 0;
    for (const keyId of this.parser.getResourceIds(template)) {
      for (const userId of literalUsersOfAccessKey(template, keyId)) {
        if (!graph.hasNode(userId) || graph.hasEdge(userId, keyId)) continue;
        if (this.getAllDependents(graph, keyId).has(userId)) continue;
        graph.setEdge(userId, keyId);
        added++;
      }
    }
    return added;
  }

  private addPoolDefaultEdges(graph: GraphType, template: CloudFormationTemplate): number {
    let added = 0;
    for (const { clientId, defaultId } of poolDefaultEdges(template, this.parser)) {
      if (graph.hasEdge(clientId, defaultId)) continue;
      if (this.getAllDependents(graph, defaultId).has(clientId)) {
        this.logger.debug(
          safeMsg`Skipped implicit edge (pool default) from ${displayIdent(clientId)} to ${displayIdent(defaultId)}: it would close a cycle`
        );
        continue;
      }
      graph.setEdge(clientId, defaultId);
      added++;
      this.logger.debug(
        safeMsg`Added implicit edge (pool default) from ${displayIdent(clientId)} to ${displayIdent(defaultId)}`
      );
    }
    return added;
  }

  private addMovedAttrReaderEdges(graph: GraphType, template: CloudFormationTemplate): number {
    let added = 0;
    for (const { moverId, readerId } of movedAttrReaderEdges(template, this.parser)) {
      if (graph.hasEdge(moverId, readerId)) continue;
      if (this.getAllDependents(graph, readerId).has(moverId)) {
        this.logger.debug(
          safeMsg`Skipped implicit edge (moved attribute) from ${displayIdent(moverId)} to ${displayIdent(readerId)}: it would close a cycle`
        );
        continue;
      }
      graph.setEdge(moverId, readerId);
      added++;
      this.logger.debug(
        safeMsg`Added implicit edge (moved attribute) from ${displayIdent(moverId)} to ${displayIdent(readerId)}`
      );
    }
    return added;
  }

  /**
   * Skip an edge when the resource already reaches the policy: adding it closes a cycle
   * CloudFormation never sees.
   */
  private addCustomResourcePolicyEdges(graph: GraphType, template: CloudFormationTemplate): number {
    const rolePolicies = this.buildRolePoliciesMap(template);
    if (rolePolicies.size === 0) {
      return 0;
    }

    let added = 0;
    for (const logicalId of this.parser.getResourceIds(template)) {
      const resource = this.parser.getResource(template, logicalId);
      if (!resource) continue;
      const roleId = this.roleWhosePoliciesGate(template, resource);
      if (!roleId) continue;
      const label = this.isCustomResourceType(resource.Type)
        ? 'custom resource policy'
        : 'role policy';

      const policies = rolePolicies.get(roleId);
      if (!policies) continue;

      const downstream = this.getAllDependents(graph, logicalId);

      for (const policyId of policies) {
        if (policyId === logicalId) continue;
        if (!graph.hasNode(policyId)) continue;
        if (graph.hasEdge(policyId, logicalId)) continue;
        if (downstream.has(policyId)) {
          this.logger.debug(
            safeMsg`Skipped implicit edge (${label}) from ${displayIdent(policyId)} to ${displayIdent(logicalId)}: it would close a cycle, the policy already runs after the resource`
          );
          continue;
        }
        graph.setEdge(policyId, logicalId);
        added++;
        this.logger.debug(
          `Added implicit edge (${label}) from ${displayIdent(policyId)} to ${displayIdent(logicalId)}`
        );
      }
    }

    if (added > 0) {
      this.logger.debug(`Added ${added} implicit edges for custom resource policies`);
    }
    return added;
  }

  private addLambdaVpcEdges(graph: GraphType, template: CloudFormationTemplate): number {
    const edges = extractLambdaVpcDeleteDeps(template.Resources);
    if (edges.length === 0) return 0;

    let added = 0;
    for (const edge of edges) {
      const depId = edge.after;
      const dependentId = edge.before;
      if (!graph.hasNode(depId) || !graph.hasNode(dependentId)) continue;
      if (graph.hasEdge(depId, dependentId)) continue;
      graph.setEdge(depId, dependentId);
      added++;
      this.logger.debug(
        `Added implicit edge (lambda vpc) from ${displayIdent(depId)} to ${displayIdent(dependentId)}`
      );
    }

    if (added > 0) {
      this.logger.debug(`Added ${added} implicit edges for Lambda VpcConfig`);
    }
    return added;
  }

  private roleWhosePoliciesGate(
    template: CloudFormationTemplate,
    resource: TemplateResource
  ): string | undefined {
    const props = resource.Properties ?? {};
    const roleProperty = ROLE_POLICY_DEPENDENT_TYPES.get(resource.Type);
    if (roleProperty !== undefined) {
      return this.extractLogicalIdFromReference(props[roleProperty]);
    }
    if (!this.isCustomResourceType(resource.Type)) return undefined;
    const lambdaId = this.extractLogicalIdFromReference(props['ServiceToken']);
    if (!lambdaId) return undefined;
    const lambdaResource = this.parser.getResource(template, lambdaId);
    if (!lambdaResource || lambdaResource.Type !== 'AWS::Lambda::Function') return undefined;
    return this.extractLogicalIdFromReference((lambdaResource.Properties ?? {})['Role']);
  }

  private isCustomResourceType(type: string): boolean {
    return type === 'AWS::CloudFormation::CustomResource' || type.startsWith('Custom::');
  }

  private buildRolePoliciesMap(template: CloudFormationTemplate): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();

    for (const [policyId, resource] of Object.entries(template.Resources)) {
      if (!IAM_ROLE_POLICY_TYPES.has(resource.Type)) continue;

      for (const roleId of this.extractAttachedRoleIds(resource)) {
        let set = map.get(roleId);
        if (!set) {
          set = new Set();
          map.set(roleId, set);
        }
        set.add(policyId);
      }
    }

    return map;
  }

  private extractAttachedRoleIds(resource: TemplateResource): string[] {
    const ids: string[] = [];
    const props = resource.Properties ?? {};

    const roles = props['Roles'];
    if (Array.isArray(roles)) {
      for (const entry of roles) {
        const id = this.extractLogicalIdFromReference(entry);
        if (id) ids.push(id);
      }
    }

    const roleName = props['RoleName'];
    const roleNameId = this.extractLogicalIdFromReference(roleName);
    if (roleNameId) ids.push(roleNameId);

    return ids;
  }

  private extractLogicalIdFromReference(value: unknown): string | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const obj = value as Record<string, unknown>;

    if ('Ref' in obj && typeof obj['Ref'] === 'string') {
      const ref = obj['Ref'];
      return ref.startsWith('AWS::') ? undefined : ref;
    }

    if ('Fn::GetAtt' in obj) {
      const getAtt = obj['Fn::GetAtt'];
      if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') {
        return getAtt[0];
      }
      if (typeof getAtt === 'string') {
        return splitGetAttStringForm(getAtt)?.logicalId;
      }
    }

    return undefined;
  }
}
