/**
 * SSM treats `x` and `/x` as one parameter; re-spell only names cdkd provably generated, never
 * declared or multi-level ones.
 */
import { generatedNameFor, withStackScope } from '../provisioning/resource-name.js';
import { nameGenerationOf } from '../state/name-generation.js';
import { stackInstanceIdOf } from '../state/stack-instance-id.js';
import { safeMsg } from '../utils/display-safe.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';

const SSM_PARAMETER = 'AWS::SSM::Parameter';

export interface SlashedSsmNameHeal {
  logicalId: string;
  from: string;
  to: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function generatedNames(
  logicalId: string,
  stackName: string,
  stackInstanceId: string | undefined,
  record: ResourceState
): string[] {
  const names = [
    withStackScope({ stackName, stackInstanceId: undefined, nameGenerations: undefined }, () =>
      generatedNameFor(SSM_PARAMETER, logicalId)
    ),
  ];
  if (stackInstanceId !== undefined) {
    const generation = nameGenerationOf(record, logicalId);
    names.push(
      withStackScope(
        { stackName, stackInstanceId, nameGenerations: new Map([[logicalId, generation]]) },
        () => generatedNameFor(SSM_PARAMETER, logicalId)
      )
    );
  }
  return names;
}

function healedRecord(
  logicalId: string,
  record: unknown,
  template: CloudFormationTemplate,
  stackName: string,
  stackInstanceId: string | undefined
): { record: ResourceState; heal: SlashedSsmNameHeal } | undefined {
  if (!isObject(record) || record['resourceType'] !== SSM_PARAMETER) return undefined;
  const physicalId = record['physicalId'];
  if (typeof physicalId !== 'string' || !/^\/[^/]+$/.test(physicalId)) return undefined;
  const declared = template.Resources?.[logicalId];
  if (!isObject(declared) || declared['Type'] !== SSM_PARAMETER) return undefined;
  const properties = declared['Properties'] ?? {};
  // Must match applyDefaultNameForFallback: a falsy `Name` is generated over.
  if (!isObject(properties) || properties['Name']) return undefined;
  const recordedProperties = record['properties'];
  if (isObject(recordedProperties) && recordedProperties['Name']) return undefined;
  const state = record as unknown as ResourceState;
  const to = physicalId.slice(1);
  let names: string[];
  try {
    names = generatedNames(logicalId, stackName, stackInstanceId, state);
  } catch {
    return undefined;
  }
  if (!names.includes(to)) return undefined;
  const observed = state.observedProperties;
  const healed: ResourceState = {
    ...state,
    physicalId: to,
    ...(isObject(observed) &&
      observed['Name'] === physicalId && { observedProperties: { ...observed, Name: to } }),
  };
  return { record: healed, heal: { logicalId, from: physicalId, to } };
}

export function healSlashedSsmParameterNames(
  state: StackState,
  template: CloudFormationTemplate,
  stackName: string
): { resources: Record<string, ResourceState>; heals: SlashedSsmNameHeal[] } {
  const resources = state.resources ?? {};
  const heals: SlashedSsmNameHeal[] = [];
  if (!isObject(resources)) return { resources, heals };
  let stackInstanceId: string | undefined;
  try {
    stackInstanceId = stackInstanceIdOf(state, stackName);
  } catch {
    return { resources, heals };
  }
  let healedResources: Record<string, ResourceState> | undefined;
  for (const [logicalId, record] of Object.entries(resources)) {
    const result = healedRecord(logicalId, record, template, stackName, stackInstanceId);
    if (result === undefined) continue;
    healedResources ??= { ...resources };
    healedResources[logicalId] = result.record;
    heals.push(result.heal);
  }
  return { resources: healedResources ?? resources, heals };
}

export function slashedSsmNameHealNote(heal: SlashedSsmNameHeal): string {
  return (
    safeMsg`SSM parameter ${heal.logicalId}: its recorded name ${heal.from} is ` +
    safeMsg`re-spelled ${heal.to} (the same parameter in SSM), so Ref and CDK's ` +
    `grantRead / grantWrite ARN name it; resources referencing it update to the new spelling ` +
    `(go-to-k/cdkd#6274)`
  );
}

export function slashedSsmNameHealPendingNote(heal: SlashedSsmNameHeal, stackName: string): string {
  return (
    safeMsg`SSM parameter ${heal.logicalId} of nested stack ${stackName}: its recorded name ` +
    safeMsg`${heal.from} is re-spelled ${heal.to} on the next deploy that updates this nested ` +
    `stack, not on this one (go-to-k/cdkd#6274)`
  );
}

export function slashedSsmNameHealAdoptedNote(heal: SlashedSsmNameHeal): string {
  return (
    safeMsg`SSM parameter ${heal.logicalId} (adopted back): the deploy re-spells its recorded ` +
    safeMsg`name ${heal.from} as ${heal.to} and updates resources referencing it; this ` +
    `preview does not show those updates (go-to-k/cdkd#6274)`
  );
}

function readsRef(value: unknown, logicalId: string): boolean {
  if (Array.isArray(value)) return value.some((item) => readsRef(item, logicalId));
  if (!isObject(value)) return false;
  if (value['Ref'] === logicalId) return true;
  const sub = value['Fn::Sub'];
  const subText = Array.isArray(sub) ? sub[0] : sub;
  if (typeof subText === 'string' && subText.includes(`\${${logicalId}}`)) return true;
  return Object.values(value).some((child) => readsRef(child, logicalId));
}

export function healsReadByExports(
  heals: readonly SlashedSsmNameHeal[],
  template: CloudFormationTemplate
): SlashedSsmNameHeal[] {
  const exported = Object.values(template.Outputs ?? {}).filter(
    (output) => isObject(output) && output['Export'] !== undefined
  );
  return heals.filter((heal) => exported.some((output) => readsRef(output.Value, heal.logicalId)));
}
