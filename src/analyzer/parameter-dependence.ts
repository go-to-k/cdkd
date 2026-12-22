import { TemplateParser } from './template-parser.js';
import type { CloudFormationTemplate } from '../types/resource.js';

const KNOWN_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Cidr',
]);

const SUB_VARIABLE = /\$\{([^!}][^}]*)\}/g;

export interface ParameterDependencies {
  readonly names: ReadonlySet<string>;
  /**
   * A plain `Ref` is excluded: it yields the physical id, and following it would over-spread
   * refusals.
   */
  readonly attributeTargets: ReadonlySet<string>;
  readonly unclassifiable: boolean;
}

/** May throw `RangeError` on a very deep bag; callers must fail closed. */
export function collectParameterDependencies(
  properties: unknown,
  resourceCondition: unknown,
  template: CloudFormationTemplate
): ParameterDependencies {
  const names = new Set<string>();
  const attributeTargets = new Set<string>();
  const visitedConditions = new Set<string>();
  let unclassifiable = false;

  const conditions =
    template.Conditions !== null && typeof template.Conditions === 'object'
      ? (template.Conditions as Record<string, unknown>)
      : {};

  const followCondition = (name: unknown): void => {
    if (typeof name !== 'string') {
      unclassifiable = true;
      return;
    }
    if (visitedConditions.has(name)) return;
    visitedConditions.add(name);
    if (!Object.hasOwn(conditions, name)) {
      unclassifiable = true;
      return;
    }
    walk(conditions[name], true);
  };

  const walk = (node: unknown, inConditions: boolean): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const element of node) walk(element, inConditions);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'Ref') {
        if (typeof value === 'string') names.add(value);
        else unclassifiable = true;
        continue;
      }
      if (key === 'Fn::Sub') {
        const text = Array.isArray(value) ? (value as unknown[])[0] : value;
        if (typeof text !== 'string' || (Array.isArray(value) && value.length !== 2)) {
          unclassifiable = true;
        } else {
          for (const match of text.matchAll(SUB_VARIABLE)) {
            const variable = (match[1] ?? '').trim();
            names.add(variable);
            const dot = variable.indexOf('.');
            if (dot > 0) {
              names.add(variable.slice(0, dot));
              attributeTargets.add(variable.slice(0, dot));
            }
          }
        }
        if (Array.isArray(value)) walk(value[1], inConditions);
        continue;
      }
      if (key === 'Fn::GetAtt') {
        const target = Array.isArray(value) ? (value as unknown[])[0] : value;
        if (typeof target === 'string') {
          const dot = target.indexOf('.');
          const logicalId = Array.isArray(value) || dot <= 0 ? target : target.slice(0, dot);
          names.add(logicalId);
          attributeTargets.add(logicalId);
        } else {
          unclassifiable = true;
        }
        walk(value, inConditions);
        continue;
      }
      if (key === 'Fn::If') {
        if (Array.isArray(value) && value.length === 3) {
          followCondition(value[0]);
          walk(value[1], inConditions);
          walk(value[2], inConditions);
        } else {
          unclassifiable = true;
        }
        continue;
      }
      if (key === 'Condition' && inConditions) {
        followCondition(value);
        continue;
      }
      if (key.startsWith('Fn::') && !KNOWN_INTRINSICS.has(key)) {
        unclassifiable = true;
      }
      walk(value, inConditions);
    }
  };

  walk(properties, false);
  if (resourceCondition !== undefined) followCondition(resourceCondition);
  return { names, attributeTargets, unclassifiable };
}

/**
 * Ignore parameters nothing names: CDK's `BootstrapVersion` is always divergent. Fail closed if
 * the walk throws.
 */
export function reachableDivergentParameters(
  template: CloudFormationTemplate,
  divergent: ReadonlySet<string>,
  rawBags: readonly unknown[]
): Set<string> {
  if (divergent.size === 0) return new Set();
  try {
    const roots = [rawBags, template.Resources, template.Outputs, template.Conditions];
    const named = new Set(collectParameterDependencies(roots, undefined, template).names);
    const parser = new TemplateParser();
    for (const root of roots) {
      if (root === null || typeof root !== 'object') continue;
      for (const name of parser.extractReferences(root)) named.add(name);
    }
    return new Set([...divergent].filter((name) => named.has(name)));
  } catch {
    return new Set(divergent);
  }
}

export function namesAnyDeclaredParameter(template: CloudFormationTemplate): boolean {
  const declared = template.Parameters;
  if (declared === null || typeof declared !== 'object') return false;
  const names = new Set(Object.keys(declared));
  return names.size > 0 && reachableDivergentParameters(template, names, []).size > 0;
}

export interface ParameterTaint {
  readonly refused: ReadonlySet<string>;
  readonly unclassifiable: ReadonlySet<string>;
  readonly parametersHit: ReadonlySet<string>;
}

/**
 * Judge the template definition as well as the state bag: a preserved record's bag can hold
 * resolved literals that name no parameter.
 */
export function computeParameterTaint(
  template: CloudFormationTemplate,
  stateBags: ReadonlyMap<string, unknown>,
  divergent: ReadonlySet<string>
): ParameterTaint {
  const refused = new Set<string>();
  const unclassifiable = new Set<string>();
  const parametersHit = new Set<string>();
  if (divergent.size === 0) return { refused, unclassifiable, parametersHit };

  const templateResources =
    template.Resources !== null && typeof template.Resources === 'object'
      ? (template.Resources as Record<string, unknown>)
      : {};
  const readers = new Map<string, Set<string>>();
  for (const logicalId of new Set([...Object.keys(templateResources), ...stateBags.keys()])) {
    const definition = Object.hasOwn(templateResources, logicalId)
      ? templateResources[logicalId]
      : undefined;
    const record =
      definition !== null && typeof definition === 'object'
        ? (definition as Record<string, unknown>)
        : {};
    try {
      const dependencies = collectParameterDependencies(
        [record['Properties'], stateBags.get(logicalId)],
        record['Condition'],
        template
      );
      readers.set(logicalId, new Set(dependencies.attributeTargets));
      const hits = [...dependencies.names].filter((name) => divergent.has(name));
      for (const name of hits) parametersHit.add(name);
      if (hits.length > 0) refused.add(logicalId);
      else if (dependencies.unclassifiable) {
        refused.add(logicalId);
        unclassifiable.add(logicalId);
      }
    } catch {
      refused.add(logicalId);
      unclassifiable.add(logicalId);
    }
  }
  for (let grew = refused.size > 0; grew;) {
    grew = false;
    for (const [logicalId, targets] of readers) {
      if (refused.has(logicalId)) continue;
      if (![...targets].some((target) => refused.has(target))) continue;
      refused.add(logicalId);
      grew = true;
    }
  }
  return { refused, unclassifiable, parametersHit };
}

export type ParameterNamingVerdict = ((logicalId: string) => boolean) & {
  readonly failedClosed: 'unreadable-template' | 'walk-threw' | undefined;
};

/**
 * Fails closed, never throws; `failedClosed` is a cause class, never a template value or error
 * message.
 */
export function resourcesNamingDeclaredParameter(
  template: CloudFormationTemplate | undefined
): ParameterNamingVerdict {
  const everything = (failedClosed: 'unreadable-template' | 'walk-threw'): ParameterNamingVerdict =>
    Object.assign(() => true, { failedClosed });
  try {
    if (template === undefined || template === null || typeof template !== 'object') {
      return everything('unreadable-template');
    }
    const resources: unknown = template.Resources;
    if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
      return everything('unreadable-template');
    }
    const parameters: unknown = template.Parameters;
    if (
      parameters !== undefined &&
      (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters))
    ) {
      return everything('unreadable-template');
    }
    const declared = new Set(Object.keys(parameters ?? {}));
    const divergent = reachableDivergentParameters(template, declared, []);
    const refused = computeParameterTaint(template, new Map(), divergent).refused;
    return Object.assign((logicalId: string) => refused.has(logicalId), {
      failedClosed: undefined,
    });
  } catch {
    return everything('walk-threw');
  }
}
