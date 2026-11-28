import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
/**
 * Plan-time refusal for a resource `Type` change that involves a NESTED STACK
 * row (issue [#2668](https://github.com/go-to-k/cdkd/issues/2668)).
 *
 * ## History, and what is still true
 *
 * This guard shipped as a stopgap while a replacement ran BOTH halves on the
 * TEMPLATE's type, which dispatched the old resource's delete at the new type's
 * provider. For `AWS::CloudFormation::Stack` that was catastrophic:
 * `NestedStackProvider.delete` IGNORES the physical id it is handed and derives
 * `<parent>~<logicalId>`, so the mis-route destroyed a whole child stack.
 *
 * The routing is fixed: the old half of a replacement routes on the STATE
 * record's type and the create on the template's
 * (docs/design/2668-type-change-routing.md). Every other type pair is now
 * replaced normally. This pair is STILL refused, deliberately, because correct
 * routing is necessary here and not sufficient:
 *
 *   - the replacement path deletes the old half as a best-effort CLEANUP step
 *     whose failure is a warning. For a single resource that strands one
 *     resource; for a nested stack it strands a child stack, its state record
 *     at `<parent>~<logicalId>` and every resource it owns, under a green
 *     deploy;
 *   - in the other direction the create half is a whole child-stack deploy run
 *     as one row of a replacement, a path no test or fixture has entered;
 *   - neither direction has been exercised against real AWS.
 *
 * Lifting the refusal is a separate decision with its own fixture, not a side
 * effect of the routing fix.
 *
 * ## No escape hatch
 *
 * Deliberately absolute, matching the sibling refusal issue #2567 shipped for
 * the FLAGGED half (`recreate-targets.ts`'s `blockedNestedStackTargets`,
 * refused in both directions with no `--force-stateful-recreation` bypass). The
 * remedy costs the user a rename.
 */

import type { ResourceChange, ResourceState } from '../types/state.js';
import { isCustomResource } from '../provisioning/provider-registry.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import { segmentAfterAnchor } from '../provisioning/composite-id.js';
import { parseLambdaFunctionAddress } from '../utils/lambda-function-name.js';
import { ingressRuleSourceKey, recordedSgRuleId } from '../provisioning/sg-rule-identity.js';
import { isUsableIdentityValue } from './recorded-identity-attributes.js';

/**
 * Do two records of ONE type that carry the SAME physical id nonetheless name
 * two DIFFERENT resources? (issue [#3892](https://github.com/go-to-k/cdkd/issues/3892))
 *
 * For almost every type an id is self-describing, so no — and this answers
 * `false`, leaving every caller's id-equality reading byte-for-byte as it was.
 * Five types are exceptions. `AWS::Lambda::Permission` (go-to-k/cdkd#5137):
 * see {@link permissionsOnDifferentFunctions}. `AWS::EC2::SecurityGroupIngress`
 * (go-to-k/cdkd#7071): see {@link ingressRulesFromDifferentSources}. The two
 * API Gateway stage types (go-to-k/cdkd#7072): see {@link stagesOnDifferentApis}.
 * `AWS::Scheduler::Schedule` (go-to-k/cdkd#7233): see {@link schedulesInDifferentGroups}.
 * Every registered SDK type is classified in `tests/unit/deployment/equal-id-population.test.ts`,
 * which fails on a new type until someone decides whether it belongs here. And `AWS::Glue::Table`: its id `<databaseName>|<tableName>` is
 * placed by the recorded `DatabaseName`, and since both names may contain `|`,
 * table `db|orders` in database `my` and table `orders` in database `my|db`
 * share the id `my|db|orders`. A replacement that changes both names can
 * therefore create a genuinely NEW table under the old id, and reading the
 * equal id as "the create returned the existing resource" would strand it
 * (deploy) or refuse to restore the old one (rollback).
 *
 * Answers `true` only when BOTH records' `DatabaseName` ANCHOR the shared id —
 * the id starts with `<DatabaseName>|` on each side, so each is the database
 * that record's readers will address — and the two differ: two databases, so
 * two tables. (Two anchors of one id are equal or one extends the other past a
 * `|`, so no case folding can make two different anchors one database.) A `DatabaseName` that does not anchor the id says nothing about the
 * table the id names: `cdkd import` can record `a|b` beside a template
 * `DatabaseName` of `x`, and its readers then address `a.b` by the two-segment
 * reading, so comparing `x` with a corrected `a` would call one table two.
 * Anything it cannot place — a non-anchoring value, an unresolved intrinsic, a
 * `{{resolve:...}}` expression, a redaction mask, an absent bag — answers
 * `false`, the pre-#3892 reading. That is the SAFE direction: `false` keeps the
 * name-idempotent refusals, whereas a wrong `true` would let the engine delete
 * "the old resource" by an id that is in fact the one it just created.
 */
/**
 * go-to-k/cdkd#7072: the types {@link equalIdNamesDifferentResources} decides,
 * fenced against the reviewed classification of every registered SDK type in
 * `tests/unit/deployment/equal-id-population.test.ts`.
 */
export const EQUAL_ID_HOOK_TYPES: ReadonlySet<string> = new Set([
  'AWS::Glue::Table',
  'AWS::Lambda::Permission',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Stage',
  'AWS::Scheduler::Schedule',
]);

export function equalIdNamesDifferentResources(input: {
  resourceType: string;
  /** The id both records carry (the call sites act only where the two are equal). */
  physicalId: string | undefined;
  oldProperties: Record<string, unknown> | undefined;
  newProperties: Record<string, unknown> | undefined;
}): boolean {
  if (!EQUAL_ID_HOOK_TYPES.has(input.resourceType)) return false;
  if (input.resourceType === 'AWS::Lambda::Permission') {
    return permissionsOnDifferentFunctions(input.oldProperties, input.newProperties);
  }
  if (input.resourceType === 'AWS::EC2::SecurityGroupIngress') {
    return ingressRulesFromDifferentSources(input.oldProperties, input.newProperties);
  }
  if (input.resourceType === 'AWS::Scheduler::Schedule') {
    return schedulesInDifferentGroups(input.oldProperties, input.newProperties);
  }
  const parentKey = STAGE_PARENT_KEYS[input.resourceType];
  if (parentKey !== undefined) {
    return stagesOnDifferentApis(input.oldProperties, input.newProperties, parentKey);
  }
  if (input.resourceType !== 'AWS::Glue::Table' || input.physicalId === undefined) return false;
  const oldDb = input.oldProperties?.['DatabaseName'];
  const newDb = input.newProperties?.['DatabaseName'];
  if (typeof oldDb !== 'string' || typeof newDb !== 'string') return false;
  if (holdsMaskLeaf(oldDb) || holdsMaskLeaf(newDb)) return false;
  if (
    segmentAfterAnchor(input.physicalId, oldDb) === undefined ||
    segmentAfterAnchor(input.physicalId, newDb) === undefined
  ) {
    return false;
  }
  // Both anchor the SAME id, so they are equal or one is a strict prefix of
  // the other plus `|` (`my` and `my|db` on `my|db|orders`). Case folding
  // cannot make two such strings one database: an anchor matches exactly.
  return oldDb !== newDb;
}

/**
 * go-to-k/cdkd#5137: a Lambda permission's id is its StatementId, which AWS
 * scopes to the function, and a legacy stack's id is the bare logical id. So
 * a replacement moving the permission to another function creates a NEW
 * statement under the old id. Two different functions are proven only by two
 * readable unqualified spellings whose function NAMES differ. A qualified
 * ARN, an alias, a mask or an absent bag answers `false`, the safe direction.
 */
function permissionsOnDifferentFunctions(
  oldProperties: Record<string, unknown> | undefined,
  newProperties: Record<string, unknown> | undefined
): boolean {
  const oldFn = oldProperties?.['FunctionName'];
  const newFn = newProperties?.['FunctionName'];
  if (typeof oldFn !== 'string' || typeof newFn !== 'string') return false;
  if (holdsMaskLeaf(oldFn) || holdsMaskLeaf(newFn)) return false;
  const oldName = parseLambdaFunctionAddress(oldFn)?.name;
  const newName = parseLambdaFunctionAddress(newFn)?.name;
  return oldName !== undefined && newName !== undefined && oldName !== newName;
}

/**
 * go-to-k/cdkd#7071: a standalone ingress rule's id is
 * `<GroupId>|<IpProtocol>|<FromPort>|<ToPort>`, with no source, so a
 * replacement changing only the source (`CidrIp`, `SourceSecurityGroupId`, all
 * create-only) creates a NEW rule under the old id. EC2 keeps one rule per
 * group, protocol, ports and source, so two readable sources that differ are
 * two rules. A mask, an intrinsic, a group named by `SourceSecurityGroupName`
 * or an absent bag answers `false`, the safe direction.
 */
function ingressRulesFromDifferentSources(
  oldProperties: Record<string, unknown> | undefined,
  newProperties: Record<string, unknown> | undefined
): boolean {
  const oldSource = ingressRuleSourceKey(oldProperties);
  const newSource = ingressRuleSourceKey(newProperties);
  // A mask anywhere in a value, or a secret reference, is no source.
  if (!isUsableIdentityValue(oldSource) || !isUsableIdentityValue(newSource)) return false;
  return oldSource !== newSource;
}

/**
 * go-to-k/cdkd#7072: a stage's id is its bare stage name, scoped by an API the
 * id does not carry, so a stage moved to a replaced API (`$default` on a new
 * HTTP API, `prod` on a new REST API) is a NEW stage under the old id.
 */
const STAGE_PARENT_KEYS: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Stage': 'RestApiId',
  'AWS::ApiGatewayV2::Stage': 'ApiId',
};

/**
 * Two stages are proven different only by two readable API ids that differ
 * (AWS mints them, case-sensitive). A mask, a secret reference, an intrinsic
 * or an absent bag answers `false`, the safe direction.
 */
function stagesOnDifferentApis(
  oldProperties: Record<string, unknown> | undefined,
  newProperties: Record<string, unknown> | undefined,
  parentKey: string
): boolean {
  const oldApi = oldProperties?.[parentKey];
  const newApi = newProperties?.[parentKey];
  if (!isUsableIdentityValue(oldApi) || !isUsableIdentityValue(newApi)) return false;
  return oldApi !== newApi;
}

/**
 * go-to-k/cdkd#7233: a schedule's id is its bare `Name`, which AWS scopes to
 * the schedule group, so a schedule moved to another group (a replaced
 * `AWS::Scheduler::ScheduleGroup`) is a NEW schedule under the old id. The
 * deploy moves it delete-first, but a rollback reverses that create-first when
 * the old group is another op's replaced resource (`markDeleteFirstBlocked`),
 * and the re-create in the old group then returns the old id: reading that as
 * "the create returned the live new schedule" kept the new schedule's record
 * (its new group) while AWS held the old one, so the next deploy planned no
 * change for the schedule and its cleanup deleted the old group, and the
 * schedule with it.
 *
 * Absent `GroupName` is the `default` group. Two groups are proven different
 * by two readable names that differ; group names are case-sensitive (measured:
 * `GetScheduleGroup` does not find `a-Ab` as `a-ab`). A mask, a secret
 * reference, an intrinsic or an absent bag answers `false`, the safe direction.
 */
function schedulesInDifferentGroups(
  oldProperties: Record<string, unknown> | undefined,
  newProperties: Record<string, unknown> | undefined
): boolean {
  if (oldProperties === undefined || newProperties === undefined) return false;
  const group = (props: Record<string, unknown>): unknown =>
    props['GroupName'] === undefined ? 'default' : props['GroupName'];
  const oldGroup = group(oldProperties);
  const newGroup = group(newProperties);
  if (!isUsableIdentityValue(oldGroup) || !isUsableIdentityValue(newGroup)) return false;
  return oldGroup !== newGroup;
}

/**
 * go-to-k/cdkd#7084: do two records of one type under the same physical id
 * carry DIFFERENT AWS-minted ids, which proves two resources whatever their
 * properties say? A standalone ingress rule records its `sgr-` rule id at
 * create; two different ones are two rules even when the source is a
 * redaction mask or a secret reference the property compare cannot read. Any
 * record without one (written before cdkd recorded it) answers `false`, the
 * property-based reading.
 */
export function recordedIdsNameDifferentResources(
  resourceType: string,
  oldAttributes: Readonly<Record<string, unknown>> | undefined,
  newAttributes: Readonly<Record<string, unknown>> | undefined
): boolean {
  if (resourceType !== 'AWS::EC2::SecurityGroupIngress') return false;
  const oldId = recordedSgRuleId(oldAttributes);
  const newId = recordedSgRuleId(newAttributes);
  return oldId !== undefined && newId !== undefined && oldId !== newId;
}

/**
 * Does an EQUAL physical id on the two halves of a replacement name the SAME
 * resource? (issue [#2668](https://github.com/go-to-k/cdkd/issues/2668))
 *
 * Within one type, always — which is what the engine's name-idempotent-create
 * guards and the rollback's "adopted the live new resource" shortcut assume.
 * Across a `Type` change an equal id is a coincidence of two namespaces (an SSM
 * parameter and a log group, an IAM user and an IAM group, can share a bare
 * name): the create was genuine, and the other half still has to be deleted
 * through its own type's provider.
 *
 * The ONE exception is the custom-resource family. Every `Custom::*` type and
 * `AWS::CloudFormation::CustomResource` are served by the user's handler, which
 * picks the id, so `Custom::Foo` -> `Custom::Bar` returning the same
 * `PhysicalResourceId` names the SAME resource — and "deleting the other half"
 * would send `Delete` for what the create just built. That holds only on the
 * SDK layer: Cloud Control addresses a resource by type AND identifier.
 *
 * Keyed on the TYPES, deliberately not on "both halves resolved to one provider
 * instance": `register-providers.ts` shares one instance across many types
 * whose namespaces are disjoint (`AWS::IAM::User` / `AWS::IAM::Group`, the EC2,
 * RDS, Glue, ECS families ...), and reading those as one namespace refuses a
 * genuine create on the deploy side and strands the new resource on the
 * rollback side.
 */
export function equalIdNamesSameResource(input: {
  oldType: string;
  newType: string;
  /** The layer the CREATE half of this operation routes through. */
  createLayer: 'sdk' | 'cc-api' | undefined;
  /**
   * The two halves' property bags, for a type whose id is not self-describing
   * ({@link equalIdNamesDifferentResources}). Absent keeps the type-only verdict.
   */
  oldProperties?: Record<string, unknown> | undefined;
  newProperties?: Record<string, unknown> | undefined;
  /** The shared id the bags must anchor (see {@link equalIdNamesDifferentResources}). */
  physicalId?: string | undefined;
}): boolean {
  if (input.oldType === input.newType) {
    return !equalIdNamesDifferentResources({
      resourceType: input.oldType,
      physicalId: input.physicalId,
      oldProperties: input.oldProperties,
      newProperties: input.newProperties,
    });
  }
  return (
    isCustomResource(input.oldType) &&
    isCustomResource(input.newType) &&
    input.createLayer !== 'cc-api'
  );
}

/**
 * The CFn type of a nested stack's row in its PARENT's template.
 *
 * Spelled locally rather than imported, matching
 * `src/deployment/recreate-targets/validate.ts`: importing a CLI command module
 * (`src/cli/commands/retire-cfn-stack.ts` exports one) from the deployment
 * layer would invert the dependency direction.
 */
const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

/** One refused row: a Type change with a nested-stack row on one side. */
export interface NestedStackTypeChange {
  logicalId: string;
  /** The type cdkd has RECORDED for this row — the resource that exists. */
  currentType: string;
  /** The type the TEMPLATE now declares. */
  desiredType: string;
  /** The recorded physical id of the resource that would be replaced. */
  physicalId: string;
  /**
   * Which side carries the nested-stack type. The two produce different
   * damage, so the message renders them separately.
   */
  direction: 'into-nested-stack' | 'out-of-nested-stack';
}

/**
 * Find every planned change whose recorded type and template type differ with
 * `AWS::CloudFormation::Stack` on one side.
 *
 * Reads exactly the two values a replacement's halves route on:
 * `change.resourceType` (the create) and the state record's `resourceType`
 * (the resource that actually exists, and the delete). That
 * is deliberate — deriving the "desired" type from the template again would be
 * a second implementation of the diff's own Type-change rule (metadata skip,
 * condition pruning) which could drift away from the routing decision this
 * guards.
 *
 * `changeType` is not filtered on. A Type change surfaces as an `UPDATE`, but a
 * DELETE / NO_CHANGE row cannot diverge in the first place (the diff builds
 * both from the state record's own type), so filtering would only add a way for
 * a future change-shape to slip past.
 */
export function findNestedStackTypeChanges(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
}): NestedStackTypeChange[] {
  const found: NestedStackTypeChange[] = [];
  for (const [logicalId, change] of input.changes) {
    // `Object.hasOwn`, not a bare index: `resources` is a JSON-parsed plain
    // object, so a logical id spelling an `Object.prototype` member —
    // `constructor`, `toString`, `valueOf`, `hasOwnProperty`, all valid CFn
    // logical ids — resolves down the prototype chain to a truthy value with
    // no `resourceType`. A CREATE at such an id would then be reported as a
    // Type change "from undefined", refusing a deploy that has nothing to
    // refuse.
    //
    // This makes the guard STRICTER than two call sites that index the same map
    // raw (`analyzer/diff-calculator.ts`'s CREATE-vs-UPDATE decision and
    // `deploy-engine.ts`'s per-resource previous-state read), so for such an id
    // with no own record the diff can manufacture a Type change this guard
    // skips. Deliberately left asymmetric rather than "fixed" here, because the
    // asymmetry is safe in the direction that matters and the other two sites
    // are outside this stopgap: the delete that would follow derives
    // `<parent>~constructor`, finds no child state and returns idempotently,
    // and a LIVE child at that key implies an OWN record in the parent's state
    // — which is exactly the case this guard does see.
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const currentResource = input.stateResources[logicalId];
    if (!currentResource) continue;
    const currentType = currentResource.resourceType;
    const desiredType = change.resourceType;
    if (currentType === desiredType) continue;
    const intoNested = desiredType === NESTED_STACK_RESOURCE_TYPE;
    const outOfNested = currentType === NESTED_STACK_RESOURCE_TYPE;
    if (!intoNested && !outOfNested) continue;
    found.push({
      logicalId,
      currentType,
      desiredType,
      physicalId: currentResource.physicalId,
      direction: intoNested ? 'into-nested-stack' : 'out-of-nested-stack',
    });
  }
  return found;
}

/**
 * Render the refusal. Names the logical id, BOTH types, the existing resource,
 * the child stack involved, and what to do instead.
 *
 * `stackName` is the stack being deployed, so each arm can print the child
 * stack name `<stackName>~<logicalId>` — the one piece the user cannot read off
 * their own template.
 */
export function renderNestedStackTypeChangeRefusal(
  typeChanges: readonly NestedStackTypeChange[],
  stackName: string
): string {
  const rows = typeChanges.map((tc) => {
    const shownId = displayPhysicalId(tc.currentType, tc.physicalId);
    const head =
      `  - ${tc.logicalId}: Type changes from ${tc.currentType} to ${tc.desiredType} ` +
      `(the existing ${tc.currentType} is ${shownId}).`;
    const damage =
      tc.direction === 'into-nested-stack'
        ? `    Replacing a single resource BY a nested stack is not supported: the create half ` +
          `of the replacement would deploy a whole child stack "${stackName}~${tc.logicalId}" ` +
          `as one row, while ${shownId} is still recorded under this logical id.`
        : `    Replacing a nested stack BY a single resource is not supported: a replacement ` +
          `deletes its old half as a best-effort cleanup step whose failure is only a warning, ` +
          `so the child stack "${stackName}~${tc.logicalId}" and every resource it owns could ` +
          `be left behind, untracked, under a deploy that reports success.`;
    return `${head}\n${damage}`;
  });

  return (
    `Refusing to deploy ${stackName}: ` +
    (typeChanges.length === 1
      ? `a resource changes its Type `
      : `${typeChanges.length} resources change their Type `) +
    `into or out of ${NESTED_STACK_RESOURCE_TYPE}, which cdkd does not replace in place.\n` +
    `${rows.join('\n')}\n` +
    `  Deploy this as two changes instead: give the new resource a DIFFERENT logical id ` +
    `(in CDK, rename the construct) so the existing row is deleted through its own type's ` +
    `provider and the new one is created under its own — or remove the resource in one deploy ` +
    `and add its replacement in the next. There is no flag that overrides this refusal.`
  );
}
