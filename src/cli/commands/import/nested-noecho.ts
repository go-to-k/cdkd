import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { migrationNoEchoSources, readsMigrationNoEchoSource } from './deployed-properties.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

const NO_RESOURCES = { Resources: {} } as CloudFormationTemplate;

const conditionVerdicts = new WeakMap<object, Readonly<Record<string, boolean>>>();

export function recordImportConditionVerdicts(
  stackState: object,
  conditions: Readonly<Record<string, boolean>>
): void {
  conditionVerdicts.set(stackState, conditions);
}

/**
 * Drop conditions reading parameters, AWS::StackName or AWS::StackId: the deploy may decide them
 * differently from the import.
 */
export function verdictsIndependentOfParameters(
  template: CloudFormationTemplate,
  verdicts: Readonly<Record<string, boolean>> | undefined
): Record<string, boolean> | undefined {
  if (verdicts === undefined) return undefined;
  const parameters = new Set([
    ...Object.keys(ownObject(template, 'Parameters') ?? {}),
    'AWS::StackName',
    'AWS::StackId',
  ]);
  const definitions = ownObject(template, 'Conditions') ?? {};
  const known = new Map<string, boolean>();
  const readsParameter = (name: string, visiting: Set<string>): boolean => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return false;
    visiting.add(name);
    const walk = (node: unknown, depth: number): boolean => {
      if (depth > 256) return true;
      if (node === null || typeof node !== 'object') return false;
      if (Array.isArray(node)) return node.some((item) => walk(item, depth + 1));
      const record = node as Record<string, unknown>;
      const ref = record['Ref'];
      if (typeof ref === 'string' && parameters.has(ref)) return true;
      const condition = record['Condition'];
      if (typeof condition === 'string' && readsParameter(condition, visiting)) return true;
      return Object.values(record).some((value) => walk(value, depth + 1));
    };
    const reads = walk(Object.hasOwn(definitions, name) ? definitions[name] : undefined, 0);
    visiting.delete(name);
    known.set(name, reads);
    return reads;
  };
  const kept: Record<string, boolean> = {};
  for (const [name, verdict] of Object.entries(verdicts)) {
    if (!readsParameter(name, new Set())) kept[name] = verdict;
  }
  return kept;
}

export function importConditionVerdictsOf(
  stackState: object
): Readonly<Record<string, boolean>> | undefined {
  return conditionVerdicts.get(stackState);
}

export interface ParentFedParameters {
  readonly secret: ReadonlySet<string>;
  readonly positioned: ReadonlySet<string>;
}

export const NO_PARENT_FED_PARAMETERS: ParentFedParameters = {
  secret: new Set(),
  positioned: new Set(),
};

/**
 * `secret` is fail-closed; `positioned` must mirror the deploy's rule exactly, or stale `***`
 * positions get read back from AWS.
 */
export function migrationNoEchoFedChildParameters(args: {
  parentSynthTemplate: CloudFormationTemplate;
  parentDeployedTemplate: CloudFormationTemplate | undefined;
  parentInherited: ParentFedParameters;
  parentConditions: Readonly<Record<string, boolean>> | undefined;
  childLogicalId: string;
  childTemplates: readonly (CloudFormationTemplate | undefined)[];
}): ParentFedParameters {
  const deployed = args.parentDeployedTemplate ?? NO_RESOURCES;
  const secretSources = migrationNoEchoSources(
    args.parentSynthTemplate,
    deployed,
    args.parentInherited.secret
  );
  const positionSources = {
    ...migrationNoEchoSources(
      args.parentSynthTemplate,
      NO_RESOURCES,
      args.parentInherited.positioned,
      false
    ),
    ...(args.parentConditions !== undefined && { conditions: args.parentConditions }),
  };
  const secret = new Set<string>();
  const positioned = new Set<string>();
  for (const template of [args.parentSynthTemplate, deployed]) {
    const row = ownObject(ownObject(template, 'Resources'), args.childLogicalId);
    const properties = ownObject(row, 'Properties');
    if (properties === undefined || !Object.hasOwn(properties, 'Parameters')) continue;
    const passed = properties['Parameters'];
    if (passed === undefined) continue;
    if (!isParameterMap(passed)) {
      for (const child of args.childTemplates) {
        for (const name of Object.keys(ownObject(child, 'Parameters') ?? {})) secret.add(name);
      }
      continue;
    }
    for (const [name, value] of Object.entries(passed)) {
      if (
        mentionsDynamicReferenceOrUnreadable(value) ||
        readsMigrationNoEchoSource(value, secretSources)
      ) {
        secret.add(name);
      }
      if (
        template === args.parentSynthTemplate &&
        readsMigrationNoEchoSource(value, positionSources)
      ) {
        positioned.add(name);
      }
    }
  }
  return { secret, positioned };
}

function mentionsDynamicReferenceOrUnreadable(value: unknown): boolean {
  try {
    return valueMentionsDynamicReference(value);
  } catch {
    return true;
  }
}

function isParameterMap(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return !(keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::')));
}

function ownObject(node: unknown, key: string): Record<string, unknown> | undefined {
  if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
  const value = (node as Record<string, unknown>)[key];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
