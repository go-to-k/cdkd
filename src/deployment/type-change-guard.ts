import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
/**
 * Type changes to or from a nested stack are refused on purpose: replacement cleanup is
 * best-effort, so a failed delete would strand a whole child stack.
 */

import type { ResourceChange, ResourceState } from '../types/state.js';
import { isCustomResource } from '../provisioning/provider-registry.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import { segmentAfterAnchor } from '../provisioning/composite-id.js';
import { parseLambdaFunctionAddress } from '../utils/lambda-function-name.js';
import { ingressRuleSourceKey, recordedSgRuleId } from '../provisioning/sg-rule-identity.js';
import { isUsableIdentityValue } from './recorded-identity-attributes.js';

export const EQUAL_ID_HOOK_TYPES: ReadonlySet<string> = new Set([
  'AWS::Glue::Table',
  'AWS::Lambda::Permission',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Stage',
  'AWS::Scheduler::Schedule',
]);

// When unsure answer false: a wrong true lets the engine delete the resource it just created by
// the same id.
export function equalIdNamesDifferentResources(input: {
  resourceType: string;
  physicalId: string | undefined;
  oldProperties: Record<string, unknown> | undefined;
  newProperties: Record<string, unknown> | undefined;
  oldLayer?: 'sdk' | 'cc-api' | undefined;
  newLayer?: 'sdk' | 'cc-api' | undefined;
}): boolean {
  // Within one route its id is the name, so it is not a hook type.
  if (input.resourceType === 'AWS::Glue::Connection') return connectionsOfTwoRoutes(input);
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
  return oldDb !== newDb;
}

/** Whether a value scoping an equal-id type's id is recorded but unreadable (masked). */
export function equalIdScopeHidden(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): boolean {
  const connection = properties?.['ConnectionInput'] as Record<string, unknown> | undefined;
  const scopes: unknown[] =
    resourceType === 'AWS::Lambda::Permission'
      ? [properties?.['FunctionName']]
      : resourceType === 'AWS::EC2::SecurityGroupIngress'
        ? [
            ingressRuleSourceKey(properties),
            ...[
              'SourceSecurityGroupName',
              'SourceSecurityGroupId',
              'CidrIp',
              'CidrIpv6',
              'SourcePrefixListId',
            ].map((key) => properties?.[key]),
          ]
        : resourceType === 'AWS::Scheduler::Schedule'
          ? [properties?.['GroupName']]
          : resourceType === 'AWS::Glue::Table'
            ? [properties?.['DatabaseName']]
            : resourceType === 'AWS::Glue::Connection'
              ? [properties?.['CatalogId'], connection?.['Name']]
              : STAGE_PARENT_KEYS[resourceType] !== undefined
                ? [properties?.[STAGE_PARENT_KEYS[resourceType]!]]
                : [];
  return scopes.some((scope) => typeof scope === 'string' && !isUsableIdentityValue(scope));
}

/**
 * The opposite polarity of `equalIdNamesDifferentResources`: true only when the id's scope is
 * known on both sides and agrees, so an unreadable or masked scope never proves one resource.
 */
export function equalIdScopesAgree(input: {
  resourceType: string;
  physicalId: string | undefined;
  oldProperties: Record<string, unknown> | undefined;
  newProperties: Record<string, unknown> | undefined;
  oldLayer?: 'sdk' | 'cc-api' | undefined;
  newLayer?: 'sdk' | 'cc-api' | undefined;
}): boolean {
  const { resourceType: type, oldProperties: a, newProperties: b } = input;
  if (type === 'AWS::Glue::Connection') {
    return (input.oldLayer === 'cc-api') === (input.newLayer === 'cc-api');
  }
  if (!EQUAL_ID_HOOK_TYPES.has(type)) return true;
  const agree = (x: unknown, y: unknown): boolean =>
    isUsableIdentityValue(x) && isUsableIdentityValue(y) && x === y;
  if (type === 'AWS::Lambda::Permission') {
    const name = (props: Record<string, unknown> | undefined): string | undefined => {
      const fn = props?.['FunctionName'];
      return isUsableIdentityValue(fn) ? parseLambdaFunctionAddress(fn)?.name : undefined;
    };
    return agree(name(a), name(b));
  }
  if (type === 'AWS::EC2::SecurityGroupIngress') {
    return agree(ingressRuleSourceKey(a), ingressRuleSourceKey(b));
  }
  if (type === 'AWS::Scheduler::Schedule') {
    // An empty bag may be a fallback that knows nothing: only a bag read from AWS defaults.
    if (a === undefined || b === undefined) return false;
    if (Object.keys(a).length === 0 || Object.keys(b).length === 0) return false;
    const group = (props: Record<string, unknown>): unknown => props['GroupName'] ?? 'default';
    return agree(group(a), group(b));
  }
  const parentKey = STAGE_PARENT_KEYS[type];
  if (parentKey !== undefined) return agree(a?.[parentKey], b?.[parentKey]);
  return agree(a?.['DatabaseName'], b?.['DatabaseName']);
}

/**
 * `1|x` is the SDK id of the connection `1|x`, and the Cloud Control id of `x` in catalog `1`. The
 * routes alone prove nothing: an in-place update can change the route and keep the recorded id.
 */
function connectionsOfTwoRoutes(input: {
  physicalId: string | undefined;
  oldProperties: Record<string, unknown> | undefined;
  newProperties: Record<string, unknown> | undefined;
  oldLayer?: 'sdk' | 'cc-api' | undefined;
  newLayer?: 'sdk' | 'cc-api' | undefined;
}): boolean {
  const oldIsCc = input.oldLayer === 'cc-api';
  if (oldIsCc === (input.newLayer === 'cc-api')) return false;
  const [cc, sdk] = oldIsCc
    ? [input.oldProperties, input.newProperties]
    : [input.newProperties, input.oldProperties];
  const nameIn = (props: Record<string, unknown> | undefined): unknown =>
    (props?.['ConnectionInput'] as Record<string, unknown> | null | undefined)?.['Name'];
  const catalog = cc?.['CatalogId'];
  const ccName = nameIn(cc);
  return (
    typeof catalog === 'string' &&
    typeof ccName === 'string' &&
    nameIn(sdk) === input.physicalId &&
    `${catalog}|${ccName}` === input.physicalId
  );
}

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

function ingressRulesFromDifferentSources(
  oldProperties: Record<string, unknown> | undefined,
  newProperties: Record<string, unknown> | undefined
): boolean {
  const oldSource = ingressRuleSourceKey(oldProperties);
  const newSource = ingressRuleSourceKey(newProperties);
  if (!isUsableIdentityValue(oldSource) || !isUsableIdentityValue(newSource)) return false;
  return oldSource !== newSource;
}

const STAGE_PARENT_KEYS: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Stage': 'RestApiId',
  'AWS::ApiGatewayV2::Stage': 'ApiId',
};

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
 * Cloud Control puts the catalog in front of the id the SDK route records, so an equal id from the
 * two routes names two resources: `1|x` and, in catalog `1`, `x`.
 */
const LAYER_SPELLED_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::Glue::Connection',
  'AWS::Glue::Table',
]);

/**
 * Custom resources share one handler namespace (SDK layer only). Don't compare provider instances:
 * one serves types with disjoint namespaces.
 */
export function equalIdNamesSameResource(input: {
  oldType: string;
  newType: string;
  createLayer: 'sdk' | 'cc-api' | undefined;
  oldLayer?: 'sdk' | 'cc-api' | undefined;
  oldProperties?: Record<string, unknown> | undefined;
  newProperties?: Record<string, unknown> | undefined;
  physicalId?: string | undefined;
}): boolean {
  if (input.oldType === input.newType) {
    if (
      LAYER_SPELLED_ID_TYPES.has(input.oldType) &&
      input.oldLayer !== undefined &&
      input.createLayer !== undefined &&
      input.oldLayer !== input.createLayer
    ) {
      return false;
    }
    return !equalIdNamesDifferentResources({
      resourceType: input.oldType,
      physicalId: input.physicalId,
      oldProperties: input.oldProperties,
      newProperties: input.newProperties,
      oldLayer: input.oldLayer,
      newLayer: input.createLayer,
    });
  }
  return (
    isCustomResource(input.oldType) &&
    isCustomResource(input.newType) &&
    input.createLayer !== 'cc-api'
  );
}

const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedStackTypeChange {
  logicalId: string;
  currentType: string;
  desiredType: string;
  physicalId: string;
  direction: 'into-nested-stack' | 'out-of-nested-stack';
}

export function findNestedStackTypeChanges(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
}): NestedStackTypeChange[] {
  const found: NestedStackTypeChange[] = [];
  for (const [logicalId, change] of input.changes) {
    // Object.hasOwn: logical ids like `constructor` would otherwise resolve through the prototype.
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
