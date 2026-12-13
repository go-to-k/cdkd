import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { displaySafe } from '../utils/display-safe.js';
import { splitGetAttStringForm } from '../deployment/secret-redaction.js';

/**
 * CloudFormation template parser
 *
 * Provides utilities for parsing and extracting information from
 * CloudFormation templates
 */
export class TemplateParser {
  private logger = getLogger().child('TemplateParser');

  /**
   * Extract all resource logical IDs from template
   */
  getResourceIds(template: CloudFormationTemplate): string[] {
    return Object.keys(template.Resources);
  }

  /**
   * Get a specific resource from template
   */
  getResource(template: CloudFormationTemplate, logicalId: string): TemplateResource | undefined {
    // `Object.hasOwn` (issue #2767). Three of the four callers pass an id that
    // came out of `Object.keys`, but `DagBuilder`'s Custom-Resource edge passes
    // `extractLogicalIdFromReference(serviceToken)` — fully template-controlled
    // — so a bare read answered `Object.prototype.constructor` with the `Object`
    // FUNCTION. Benign today only because the caller then compares
    // `.Type !== 'AWS::Lambda::Function'`; that is a property of the caller, not
    // of this method's contract.
    return Object.hasOwn(template.Resources, logicalId) ? template.Resources[logicalId] : undefined;
  }

  /**
   * Extract all dependencies for a resource
   *
   * Analyzes:
   * - DependsOn attribute
   * - Ref intrinsic functions
   * - Fn::GetAtt intrinsic functions
   */
  extractDependencies(resource: TemplateResource): Set<string> {
    const dependencies = new Set<string>();

    // 1. DependsOn attribute
    if (resource.DependsOn) {
      const dependsOn = Array.isArray(resource.DependsOn)
        ? resource.DependsOn
        : [resource.DependsOn];

      dependsOn.forEach((dep) => {
        if (typeof dep === 'string') {
          dependencies.add(dep);
        }
      });
    }

    // 2. Ref and Fn::GetAtt in Properties
    if (resource.Properties) {
      this.extractRefsFromValue(resource.Properties, dependencies);
    }

    // 3. Ref and Fn::GetAtt in other attributes (Metadata, UpdatePolicy, etc.)
    if (resource.Metadata) {
      this.extractRefsFromValue(resource.Metadata, dependencies);
    }

    return dependencies;
  }

  /**
   * The reference walk sees parameters and both arms of Fn::If. Only
   * resources in the supplied template can be ordering targets (#1032, #8226).
   */
  resourceDependencies(template: CloudFormationTemplate, resource: TemplateResource): string[] {
    return [...this.extractDependencies(resource)].filter((id) =>
      Object.hasOwn(template.Resources, id)
    );
  }

  /**
   * Extract resource references (Ref / Fn::GetAtt / Fn::Sub / Fn::Join /
   * Fn::Select / Fn::Split) from an arbitrary template value.
   *
   * Public wrapper over the same recursive extraction `extractDependencies`
   * uses for Properties — exposed so the diff phase can compute
   * per-property reference edges (issue #807 replacement propagation)
   * without duplicating the intrinsic walk. Unlike `extractDependencies`
   * this does NOT include `DependsOn` (which is pure ordering, not a data
   * reference — a replaced dependency carries no new value to propagate).
   */
  extractReferences(value: unknown): Set<string> {
    const references = new Set<string>();
    this.extractRefsFromValue(value, references);
    return references;
  }

  /**
   * Recursively extract Ref and Fn::GetAtt from a value
   */
  private extractRefsFromValue(value: unknown, dependencies: Set<string>): void {
    if (value === null || value === undefined) {
      return;
    }

    // Check if value is an object
    if (typeof value !== 'object') {
      return;
    }

    // Handle arrays
    if (Array.isArray(value)) {
      value.forEach((item) => this.extractRefsFromValue(item, dependencies));
      return;
    }

    // Handle objects
    const obj = value as Record<string, unknown>;

    // Check for Ref
    if ('Ref' in obj && typeof obj['Ref'] === 'string') {
      // Ignore pseudo parameters (AWS::Region, AWS::AccountId, etc.)
      if (!obj['Ref'].startsWith('AWS::')) {
        dependencies.add(obj['Ref']);
      }
      return;
    }

    // Check for Fn::GetAtt
    if ('Fn::GetAtt' in obj) {
      const getAtt = obj['Fn::GetAtt'];
      if (Array.isArray(getAtt) && getAtt.length >= 1 && typeof getAtt[0] === 'string') {
        dependencies.add(getAtt[0]);
      } else if (typeof getAtt === 'string') {
        // The STRING spelling (`"Child.Outputs.Foo"`, what the shorthand YAML
        // `!GetAtt` produces) needs the SAME edge as the array one. It got none
        // until issue #2270 -- harmless while `resolveGetAtt` refused the
        // three-segment form outright (the deploy failed loudly at resolution),
        // but that PR made the form RESOLVE, which turned a loud failure into a
        // silent RACE: with no edge the consumer can be provisioned before the
        // resource it reads. `splitGetAttStringForm` is the same predicate the
        // resolver splits with, so the graph and the resolver accept exactly
        // the same set -- an edge is drawn for precisely those references that
        // will later resolve.
        const split = splitGetAttStringForm(getAtt);
        if (split !== undefined) dependencies.add(split.logicalId);
      }
      return;
    }

    // Check for Fn::Sub
    // 1-arg form: "Fn::Sub": "string with ${X} or ${X.Attr}"
    // 2-arg form: "Fn::Sub": ["string with ${X}", { X: <value> }]
    // Per the CloudFormation spec, when ${X} appears in the body and X is NOT
    // in the explicit variable map (2-arg form), X resolves to Ref X — which
    // can point at a same-stack resource. The DAG must treat that as a real
    // dependency edge so the referenced resource is created first; otherwise
    // the resolver races and falls back to the literal placeholder, which AWS
    // rejects (see #275).
    if ('Fn::Sub' in obj) {
      const subValue = obj['Fn::Sub'];
      let body: string | undefined;
      let mapKeys: Set<string> | undefined;
      if (typeof subValue === 'string') {
        body = subValue;
      } else if (
        Array.isArray(subValue) &&
        subValue.length >= 1 &&
        typeof subValue[0] === 'string'
      ) {
        body = subValue[0];
        const variables: unknown = subValue[1];
        if (variables && typeof variables === 'object' && !Array.isArray(variables)) {
          const varMap = variables as Record<string, unknown>;
          mapKeys = new Set(Object.keys(varMap));
          // Recurse into the variable-map values — they may contain Ref / GetAtt
          // intrinsics that produce their own dependencies.
          Object.values(varMap).forEach((v) => this.extractRefsFromValue(v, dependencies));
        }
      }
      if (body !== undefined) {
        // Match the optional leading `!` so the literal-escape form `${!X}` can
        // be skipped. Per the CloudFormation spec a `${` immediately followed by
        // `!` renders as the literal `${X}` (no substitution), so it is NOT a
        // reference and must not contribute a phantom DependsOn / Ref edge.
        for (const match of body.matchAll(/\$\{(!)?([^}]+)\}/g)) {
          const isEscaped = match[1] === '!';
          if (isEscaped) continue; // Literal escape — not a reference.
          const placeholder = match[2];
          if (!placeholder) continue;
          // resolveSub checks the whole variable before trying Ref or GetAtt.
          // A binding for X does not bind X.Arn, and vice versa.
          if (mapKeys?.has(placeholder)) continue;
          // ${X.AttrName} is an implicit Fn::GetAtt — depend on X (the prefix).
          // ${X} is an implicit Ref to X.
          const dot = placeholder.indexOf('.');
          const name = dot >= 0 ? placeholder.slice(0, dot) : placeholder;
          if (!name) continue;
          // Skip pseudo parameters (AWS::Region, AWS::AccountId, etc.).
          if (name.startsWith('AWS::')) continue;
          dependencies.add(name);
        }
      }
      return;
    }

    // Check for Fn::Join / Fn::Select / Fn::Split
    //   Fn::Join:   [<delimiter: string>, [<item1>, <item2>, ...]]
    //   Fn::Select: [<index: number-or-Ref>, <array-or-intrinsic>]
    //   Fn::Split:  [<delimiter: string>, <source-string-or-intrinsic>]
    // CDK emits these (especially Fn::Join) to construct ARNs that embed
    // sibling-resource Refs / Fn::GetAtt inside the array arguments — e.g.
    // DynamoDB `Table.tableArn` synthesizes as
    //   Fn::Join: [':', ['arn', 'aws', 'dynamodb', {Ref:'AWS::Region'},
    //                    {Ref:'AWS::AccountId'}, {Fn::Join:['/',['table',{Ref:'MyTable'}]]}]]
    // and Fn::Select+Fn::Split is the canonical "extract substring from ARN"
    // pattern (Fn::Select: [5, Fn::Split: [':', Fn::GetAtt: [..., 'Arn']]]).
    // The buried Ref / Fn::GetAtt MUST contribute a DAG edge so the consumer
    // is ordered after its dependency; otherwise the deploy races. Explicit
    // recursion through each intrinsic's array argument keeps that support
    // load-bearing instead of relying on the generic fall-through below to
    // accidentally find them (see issue #286 — same class as #275/#276).
    // We do NOT add edges for the intrinsic wrapper itself, only for inner
    // refs the recursion uncovers (Ref / Fn::GetAtt / Fn::Sub, plus any
    // further-nested Fn::Join / Fn::Select / Fn::Split chain).
    if ('Fn::Join' in obj) {
      const joinValue = obj['Fn::Join'];
      if (Array.isArray(joinValue) && joinValue.length >= 2) {
        // Skip the delimiter (joinValue[0]); recurse into the items array.
        this.extractRefsFromValue(joinValue[1], dependencies);
      }
      return;
    }
    if ('Fn::Select' in obj) {
      const selectValue = obj['Fn::Select'];
      if (Array.isArray(selectValue) && selectValue.length >= 2) {
        // Index may itself be an intrinsic (rare but valid); recurse into both.
        this.extractRefsFromValue(selectValue[0], dependencies);
        this.extractRefsFromValue(selectValue[1], dependencies);
      }
      return;
    }
    if ('Fn::Split' in obj) {
      const splitValue = obj['Fn::Split'];
      if (Array.isArray(splitValue) && splitValue.length >= 2) {
        // Skip the delimiter (splitValue[0]); recurse into the source value.
        this.extractRefsFromValue(splitValue[1], dependencies);
      }
      return;
    }

    // Recursively process all values
    Object.values(obj).forEach((v) => this.extractRefsFromValue(v, dependencies));
  }

  /**
   * Check if a resource has a specific property
   */
  hasProperty(resource: TemplateResource, propertyPath: string): boolean {
    if (!resource.Properties) {
      return false;
    }

    const parts = propertyPath.split('.');
    let current: unknown = resource.Properties;

    for (const part of parts) {
      if (typeof current !== 'object' || current === null) {
        return false;
      }

      const obj = current as Record<string, unknown>;
      // `Object.hasOwn` (issue #2767): `part` is a template-controlled path
      // segment, so a bare `in` reported an `Object.prototype` member as
      // present and the walk continued into the prototype.
      if (!Object.hasOwn(obj, part)) {
        return false;
      }

      current = obj[part];
    }

    return true;
  }

  /**
   * Get a property value from a resource
   */
  getProperty(resource: TemplateResource, propertyPath: string): unknown {
    if (!resource.Properties) {
      return undefined;
    }

    const parts = propertyPath.split('.');
    let current: unknown = resource.Properties;

    for (const part of parts) {
      if (typeof current !== 'object' || current === null) {
        return undefined;
      }

      const obj = current as Record<string, unknown>;
      // `Object.hasOwn` (issue #2767): `part` is a template-controlled path
      // segment, so a bare `in` reported an `Object.prototype` member as
      // present and the walk continued into the prototype.
      if (!Object.hasOwn(obj, part)) {
        return undefined;
      }

      current = obj[part];
    }

    return current;
  }

  /**
   * Validate template structure
   */
  validateTemplate(template: unknown): template is CloudFormationTemplate {
    if (typeof template !== 'object' || template === null) {
      this.logger.error('Template is not an object');
      return false;
    }

    const t = template as Record<string, unknown>;

    if (!('Resources' in t)) {
      this.logger.error('Template missing Resources section');
      return false;
    }

    if (typeof t['Resources'] !== 'object' || t['Resources'] === null) {
      this.logger.error('Template Resources is not an object');
      return false;
    }

    const resources = t['Resources'] as Record<string, unknown>;

    // Validate each resource has a Type
    for (const [logicalId, resource] of Object.entries(resources)) {
      // A `Resources` KEY is arbitrary template JSON — nothing upstream
      // validates its characters — and both renders below print at `error`,
      // DEFAULT verbosity (issue #3479).
      if (typeof resource !== 'object' || resource === null) {
        this.logger.error(`Resource ${displaySafe(logicalId)} is not an object`);
        return false;
      }

      const r = resource as Record<string, unknown>;
      if (!('Type' in r) || typeof r['Type'] !== 'string') {
        this.logger.error(
          `Resource ${displaySafe(logicalId)} missing Type or Type is not a string`
        );
        return false;
      }
    }

    return true;
  }

  /**
   * Get all resources of a specific type
   */
  getResourcesByType(
    template: CloudFormationTemplate,
    resourceType: string
  ): Map<string, TemplateResource> {
    const resources = new Map<string, TemplateResource>();

    for (const [logicalId, resource] of Object.entries(template.Resources)) {
      if (resource.Type === resourceType) {
        resources.set(logicalId, resource);
      }
    }

    return resources;
  }

  /**
   * Count resources in template
   */
  countResources(template: CloudFormationTemplate): number {
    return Object.keys(template.Resources).length;
  }

  /**
   * Produce a copy of the template with every resource whose `Condition:`
   * key resolves to `false` removed from `Resources` (issue #840).
   *
   * CloudFormation does not strip condition-gated resources at synth time —
   * CDK emits `PremiumOnlyParam` into `Resources` with a `Condition: IsPremium`
   * key REGARDLESS of the parameter value, and the deploy engine (CFn, or in
   * cdkd's case cdkd itself) is responsible for excluding the resource when
   * its condition evaluates false. cdkd evaluates the `Conditions` section
   * (for `Fn::If` resolution) but, before this helper, never consulted the
   * resource-level `Condition:` key — so a condition-false resource was:
   *   - CREATED anyway on first deploy (it sat in the desired set), and
   *   - never DELETED when its condition flipped true -> false on a redeploy
   *     (it stayed in the desired set, diffing as NO_CHANGE).
   *
   * By pruning condition-false resources here, the rest of the pipeline
   * (type/property validation, DAG build, diff) sees the CFn-effective
   * resource set: a now-condition-false resource that exists in prior state
   * but is absent from the pruned template falls through the diff's existing
   * "in state but not in desired template -> DELETE" path, exactly as CFn
   * removes it. A resource whose `Condition` key names an unknown condition,
   * or whose condition evaluated `true`, is kept.
   *
   * The returned template shares every untouched object reference with the
   * input (only `Resources` is rebuilt) — callers must treat it as read-only,
   * which the deploy pipeline already does.
   *
   * @param template The synthesized template (raw, with all condition-gated
   *                 resources still present).
   * @param conditions The evaluated `Conditions` map (name -> boolean) from
   *                 `IntrinsicFunctionResolver.evaluateConditions`.
   */
  filterResourcesByCondition(
    template: CloudFormationTemplate,
    conditions: Record<string, boolean>
  ): CloudFormationTemplate {
    const filteredResources: Record<string, TemplateResource> = {};
    for (const [logicalId, resource] of Object.entries(template.Resources)) {
      const conditionName = resource.Condition;
      // `Object.hasOwn` on the conditions read (issue #2767): `conditionName` is
      // template-controlled. The bag `evaluateConditions` hands us has no
      // prototype today, which would make the bare read safe — but that is a
      // property of ANOTHER FILE, and this method is exported and called with
      // whatever a caller has.
      if (
        conditionName !== undefined &&
        Object.hasOwn(conditions, conditionName) &&
        conditions[conditionName] === false
      ) {
        // Both are template text: the logical id is a `Resources` key and the
        // condition name the resource's own `Condition` (issue #3479).
        this.logger.debug(
          `Excluding resource ${displaySafe(logicalId)} — condition ${displaySafe(conditionName)} is false`
        );
        continue;
      }
      // The WRITE twin of the `resolveValue` bug this sweep fixes (issue #2767).
      // `Object.entries` yields a `__proto__` logical id -- an OWN key after
      // `JSON.parse` -- and a plain assignment routes it through the inherited
      // setter: the resource is silently DROPPED from the effective template, so
      // the diff sees "in state, absent from desired" and issues a DELETE, and
      // `filteredResources` gets the resource object as its PROTOTYPE.
      if (logicalId === '__proto__') {
        Object.defineProperty(filteredResources, logicalId, {
          value: resource,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        filteredResources[logicalId] = resource;
      }
    }
    return { ...template, Resources: filteredResources };
  }
}
