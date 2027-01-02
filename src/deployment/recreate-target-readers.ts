import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, StackState } from '../types/state.js';
import type { SyntheticCreateOnly, SyntheticReads } from '../analyzer/diff-calculator/shared.js';
import {
  ReplacementRulesRegistry,
  type ReplacementSiblings,
} from '../analyzer/replacement-rules.js';
import { hidesValue } from '../analyzer/diff-calculator/resolved-create-only-move.js';
import { TemplateParser } from '../analyzer/template-parser.js';
import {
  getCreateOnlyPropertyPaths,
  isIntrinsicShaped,
  valueAtPath,
} from '../provisioning/create-only-properties.js';
import { declaresNoEcho } from './noecho-declared.js';
import { tryGetTopLevelWriteOnlyProperties } from '../provisioning/write-only-properties.js';
import { plainIdentOr, safeMsg } from '../utils/display-safe.js';
import { isSecretCapableGetAtt } from '../utils/stringify.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from './retryable-errors.js';
import { reverseReplacementRewrittenNameTypes } from './replacement-name-holder.js';
import { explicitNamePropertyFor } from '../provisioning/resource-name.js';
import { storedName } from '../provisioning/stored-name.js';
import {
  isStatefulRecreateTargetForReplace,
  type StatefulReason,
} from '../provisioning/stateful-types.js';

export interface RecreateTargetReplacedReader {
  logicalId: string;
  resourceType: string;
  reads: string;
  properties: string[];
  statefulReason: StatefulReason;
}

export async function findReplacedReadersOfRecreateTargets(input: {
  template: CloudFormationTemplate;
  state: StackState;
  targetIds: ReadonlyArray<string>;
  conditions?: Readonly<Record<string, boolean>>;
}): Promise<RecreateTargetReplacedReader[]> {
  const conditions = input.conditions;
  // Null prototype: a template id of `__proto__` must index like any other.
  const resources = Object.create(null) as CloudFormationTemplate['Resources'];
  for (const [id, resource] of Object.entries(input.template.Resources ?? {})) {
    if (
      conditions !== undefined &&
      typeof resource.Condition === 'string' &&
      conditions[resource.Condition] === false
    ) {
      continue;
    }
    resources[id] = resource;
  }
  const recordOf = (id: string): StackState['resources'][string] | undefined =>
    Object.hasOwn(input.state.resources, id) ? input.state.resources[id] : undefined;
  const targets = new Set(
    input.targetIds.filter((id) => resources[id] !== undefined && recordOf(id) !== undefined)
  );
  if (targets.size === 0) return [];
  const stableTargets = new Set(
    [...targets].filter((id) => recreateKeepsPhysicalId(resources[id]!, recordOf(id)!))
  );

  const parser = new TemplateParser();
  const rules = new ReplacementRulesRegistry();
  const readersOf = new Map<string, Map<string, Set<string>>>();
  const idOnly = new Map<string, Map<string, Set<string>>>();
  for (const [readerId, resource] of Object.entries(resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    for (const [key, value] of Object.entries(resource.Properties ?? {})) {
      const taken = conditions === undefined ? value : takenFnIfArms(value, conditions);
      for (const referencedId of parser.extractReferences(taken)) {
        if (referencedId === readerId) continue;
        let readers = readersOf.get(referencedId);
        if (!readers) {
          readers = new Map();
          readersOf.set(referencedId, readers);
        }
        let keys = readers.get(readerId);
        if (!keys) {
          keys = new Set();
          readers.set(readerId, keys);
        }
        keys.add(key);
        if (readsOnlyId(taken, referencedId)) {
          let byReader = idOnly.get(referencedId);
          if (!byReader) {
            byReader = new Map();
            idOnly.set(referencedId, byReader);
          }
          let idKeys = byReader.get(readerId);
          if (!idKeys) {
            idKeys = new Set();
            byReader.set(readerId, idKeys);
          }
          idKeys.add(key);
        }
      }
    }
  }

  const shapes = new Map<string, Promise<SyntheticCreateOnly>>();
  const shapeOf = (type: string): Promise<SyntheticCreateOnly> => {
    let pending = shapes.get(type);
    if (!pending) {
      pending = syntheticCreateOnlyOf(type);
      shapes.set(type, pending);
    }
    return pending;
  };
  const isCreateOnly = async (
    type: string,
    key: string,
    value: unknown,
    replacedId: string,
    siblings?: ReplacementSiblings
  ): Promise<boolean> => {
    if (rules.requiresReplacement(type, key, undefined, undefined, siblings)) return true;
    if (rules.isClassified(type, key)) return false;
    return createOnlyCeilingOf(
      rules,
      (v) => parser.extractReferences(v),
      type,
      key,
      await shapeOf(type),
      {
        value,
        upstreams: [replacedId],
        typeOf: (logicalId) => resources[logicalId]?.Type,
        isPublicParameter: (id) => isPublicParameter(input.template, id),
      },
      siblings
    ).requiresReplacement;
  };

  const found: RecreateTargetReplacedReader[] = [];
  const replaced = new Set<string>(targets);
  const queue = [...targets];
  while (queue.length > 0) {
    const replacedId = queue.shift()!;
    for (const [readerId, keys] of readersOf.get(replacedId) ?? []) {
      if (replaced.has(readerId)) continue;
      const record = recordOf(readerId);
      const resource = resources[readerId];
      if (!record || !resource) continue;
      const properties: string[] = [];
      for (const key of keys) {
        if (stableTargets.has(replacedId) && idOnly.get(replacedId)?.get(readerId)?.has(key)) {
          continue;
        }
        const siblings = {
          oldProperties: record.properties ?? {},
          newProperties: resource.Properties ?? {},
        };
        if (
          await isCreateOnly(resource.Type, key, resource.Properties?.[key], replacedId, siblings)
        ) {
          properties.push(key);
        }
      }
      if (properties.length === 0) continue;
      replaced.add(readerId);
      queue.push(readerId);
      found.push({
        logicalId: readerId,
        resourceType: record.resourceType,
        reads: replacedId,
        properties,
        statefulReason:
          resource.UpdateReplacePolicy === 'Retain'
            ? null
            : isStatefulRecreateTargetForReplace(
                record.resourceType,
                record.properties,
                record.observedProperties
              ),
      });
    }
  }
  return found;
}

export function renderStatefulReplacedReadersRefusal(
  readers: ReadonlyArray<RecreateTargetReplacedReader>,
  forceStatefulRecreation: boolean,
  targetFlag: '--recreate-via-*' | '--replace-resource' = '--recreate-via-*'
): string | undefined {
  if (forceStatefulRecreation) return undefined;
  const blocked = readers.filter((r) => r.statefulReason !== null);
  if (blocked.length === 0) return undefined;
  const recreate = targetFlag === '--recreate-via-*';
  return [
    `A ${targetFlag} target is read through a create-only property of a stateful resource, ` +
      `which is replaced when the ${recreate ? 'recreate' : 'replacement'} gives the target a new physical id:`,
    ...blocked.map(
      (r) =>
        safeMsg`  - ${r.logicalId} (${shownType(r.resourceType)}) reads ${r.reads} via ${r.properties.join(', ')}`
    ),
    `Re-run with --force-stateful-recreation to confirm the data loss, or drop the ${recreate ? 'recreate flag' : 'flag'}. ` +
      'Nothing was changed.',
  ].join('\n');
}

export function shownType(resourceType: string): string {
  return plainIdentOr(resourceType, 'a resource type that is not a plain identifier');
}

export async function refuseStatefulReplacedReaders(input: {
  template: CloudFormationTemplate;
  state: StackState;
  targetIds: ReadonlyArray<string>;
  conditions: Readonly<Record<string, boolean>>;
  forceStatefulRecreation: boolean;
  targetFlag?: '--recreate-via-*' | '--replace-resource';
}): Promise<void> {
  if (input.forceStatefulRecreation || input.targetIds.length === 0) return;
  const readers = await findReplacedReadersOfRecreateTargets(input);
  const refusal = renderStatefulReplacedReadersRefusal(readers, false, input.targetFlag);
  if (refusal !== undefined) {
    throw markNonRetryable(new CdkdError(refusal, 'STATEFUL_REPLACE_BLOCKED'));
  }
}

export function takenFnIfArms(
  value: unknown,
  conditions: Readonly<Record<string, boolean>>
): unknown {
  if (Array.isArray(value)) return value.map((item) => takenFnIfArms(item, conditions));
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const fnIf = obj['Fn::If'];
  if (Object.keys(obj).length === 1 && Array.isArray(fnIf) && fnIf.length === 3) {
    const [name, whenTrue, whenFalse] = fnIf as [unknown, unknown, unknown];
    if (typeof name === 'string' && Object.hasOwn(conditions, name)) {
      return takenFnIfArms(conditions[name] ? whenTrue : whenFalse, conditions);
    }
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(obj)) out[key] = takenFnIfArms(item, conditions);
  return out;
}

function recreateKeepsPhysicalId(
  resource: CloudFormationTemplate['Resources'][string],
  record: StackState['resources'][string]
): boolean {
  if (record.resourceType !== resource.Type) return false;
  if (Object.hasOwn(reverseReplacementRewrittenNameTypes(), resource.Type)) return false;
  const property = explicitNamePropertyFor(resource.Type);
  if (property === undefined) return false;
  const properties = resource.Properties ?? {};
  if (!Object.hasOwn(properties, property)) return false;
  const name = properties[property];
  return (
    typeof name === 'string' && name !== '' && record.physicalId === storedName(resource.Type, name)
  );
}

export async function syntheticCreateOnlyOf(type: string): Promise<SyntheticCreateOnly> {
  const paths = await getCreateOnlyPropertyPaths(type);
  const whole = new Set(paths.filter((path) => path.length === 1).map((path) => path[0]!));
  const nested = new Map<string, Array<readonly string[]>>();
  for (const path of paths) {
    if (path.length < 2 || whole.has(path[0]!)) continue;
    const list = nested.get(path[0]!) ?? [];
    list.push(path);
    nested.set(path[0]!, list);
  }
  if (whole.size === 0 && nested.size === 0) return { whole, nested, unconfirmable: new Set() };
  const writeOnly = await tryGetTopLevelWriteOnlyProperties(type);
  if (writeOnly === undefined) return { whole, nested, unconfirmable: 'all' };
  return {
    whole,
    nested,
    unconfirmable: new Set([...whole, ...nested.keys()].filter((key) => writeOnly.has(key))),
  };
}

/** Descends to the leaves, as the deploy's comparison does: one hidden leaf hides no other. */
function leafMovesVisibly(
  value: unknown,
  recorded: unknown,
  movesVisibly: (leaf: unknown) => boolean
): boolean {
  if (value !== null && typeof value === 'object' && !isIntrinsicShaped(value)) {
    const before =
      recorded !== null && typeof recorded === 'object'
        ? (recorded as Record<string, unknown>)
        : undefined;
    return Object.entries(value).some(([key, member]) =>
      leafMovesVisibly(
        member,
        before !== undefined && Object.hasOwn(before, key) ? before[key] : undefined,
        movesVisibly
      )
    );
  }
  return !hidesValue(recorded) && movesVisibly(value);
}

/** A parameter whose value the diff and the deploy may compare and print. */
export function isPublicParameter(template: CloudFormationTemplate, id: string): boolean {
  const parameters = template.Parameters;
  return (
    parameters !== undefined && Object.hasOwn(parameters, id) && !declaresNoEcho(parameters[id])
  );
}

export function createOnlyCeilingOf(
  rules: Pick<ReplacementRulesRegistry, 'requiresReplacement' | 'isClassified'>,
  extractReferences: (value: unknown) => ReadonlySet<string>,
  resourceType: string,
  propKey: string,
  createOnly: SyntheticCreateOnly | undefined,
  reads: SyntheticReads,
  siblings?: ReplacementSiblings
): Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'> {
  if (rules.requiresReplacement(resourceType, propKey, undefined, undefined, siblings)) {
    return { requiresReplacement: true };
  }
  if (rules.isClassified(resourceType, propKey) || createOnly === undefined) {
    return { requiresReplacement: false };
  }
  const confirmable = createOnly.unconfirmable !== 'all' && !createOnly.unconfirmable.has(propKey);
  const publicReferences = (value: unknown, path: readonly string[] = []): boolean => {
    if (reads.movesVisibly !== undefined) {
      const at = valueAtPath(reads.recorded, path);
      return leafMovesVisibly(value, at.resolved ? at.value : undefined, reads.movesVisibly);
    }
    return reads.upstreams.some((id) =>
      holdsOnlyPlainReferencesTo(value, id, reads.typeOf, reads.isPublicParameter)
    );
  };
  if (createOnly.whole.has(propKey)) {
    return { requiresReplacement: confirmable || publicReferences(reads.value) };
  }
  for (const path of createOnly.nested?.get(propKey) ?? []) {
    const at = valueAtPath(reads.value, path.slice(1));
    if (!at.resolved || at.value === undefined) continue;
    const held = extractReferences(at.value);
    if (!reads.upstreams.some((id) => held.has(id))) continue;
    if (confirmable || publicReferences(at.value, path.slice(1))) {
      return { requiresReplacement: true, nestedCreateOnlyCeiling: true };
    }
  }
  return { requiresReplacement: false };
}

export function isPlainReferenceTo(value: unknown, id: string, type: string | undefined): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const obj = value as Record<string, unknown>;
  if (keys[0] === 'Ref') return obj['Ref'] === id;
  if (keys[0] !== 'Fn::GetAtt') return false;
  if (
    type === undefined ||
    type === 'AWS::CloudFormation::CustomResource' ||
    type === 'AWS::CloudFormation::Stack' ||
    type.startsWith('Custom::')
  ) {
    return false;
  }
  const target = obj['Fn::GetAtt'];
  if (Array.isArray(target)) {
    return target.length === 2 && target[0] === id && typeof target[1] === 'string';
  }
  return typeof target === 'string' && target.startsWith(`${id}.`) && target.length > id.length + 1;
}

function plainReferenceTarget(
  node: Record<string, unknown>
): { id: string; attribute?: string } | undefined {
  const keys = Object.keys(node);
  if (keys.length !== 1) return undefined;
  if (keys[0] === 'Ref') return typeof node['Ref'] === 'string' ? { id: node['Ref'] } : undefined;
  if (keys[0] !== 'Fn::GetAtt') return undefined;
  const target = node['Fn::GetAtt'];
  if (Array.isArray(target)) {
    return typeof target[0] === 'string' && typeof target[1] === 'string'
      ? { id: target[0], attribute: target[1] }
      : undefined;
  }
  if (typeof target !== 'string') return undefined;
  const dot = target.indexOf('.');
  return dot > 0 ? { id: target.slice(0, dot), attribute: target.slice(dot + 1) } : undefined;
}

/**
 * Admit only values built from public parts: anything that may be NoEcho or secret keeps the
 * write-only exclusion.
 */
export function holdsOnlyPlainReferencesTo(
  value: unknown,
  id: string,
  typeOf: (logicalId: string) => string | undefined,
  isPublicParameter: (id: string) => boolean = () => false
): boolean {
  if (isPlainReferenceTo(value, id, typeOf(id))) return true;
  if (value === null || typeof value !== 'object') return false;
  let referencesId = false;
  const publicReference = (target: { id: string; attribute?: string }): boolean => {
    const type = typeOf(target.id);
    if (type === undefined) return target.attribute === undefined && isPublicParameter(target.id);
    if (target.attribute !== undefined) {
      if (!isPlainReferenceTo({ 'Fn::GetAtt': [target.id, target.attribute] }, target.id, type)) {
        return false;
      }
      if (isSecretCapableGetAtt(type, target.attribute)) return false;
    }
    if (target.id === id) referencesId = true;
    return true;
  };
  const literal = (text: unknown): boolean =>
    typeof text === 'string' && !text.includes('{{resolve:');
  const subPlaceholders = (template: string, variables: Record<string, unknown>): boolean => {
    for (const match of template.matchAll(/\$\{([^}]*)\}/g)) {
      const name = match[1]!.trim();
      if (name.startsWith('!')) continue;
      if (Object.hasOwn(variables, name)) continue;
      if (name.startsWith('AWS::')) continue;
      const dot = name.indexOf('.');
      const target =
        dot > 0 ? { id: name.slice(0, dot), attribute: name.slice(dot + 1) } : { id: name };
      if (!publicReference(target)) return false;
    }
    return true;
  };
  const walk = (node: unknown): boolean => {
    if (typeof node === 'string') return literal(node);
    if (node === null || typeof node !== 'object') return true;
    if (Array.isArray(node)) return node.every(walk);
    const obj = node as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.some((key) => key === 'Ref' || key.startsWith('Fn::'))) {
      if (keys.length === 1 && keys[0] === 'Fn::Join') {
        const join = obj['Fn::Join'];
        return (
          Array.isArray(join) &&
          join.length === 2 &&
          literal(join[0]) &&
          Array.isArray(join[1]) &&
          join[1].every(walk)
        );
      }
      if (keys.length === 1 && keys[0] === 'Fn::Sub') {
        const sub = obj['Fn::Sub'];
        if (typeof sub === 'string') return literal(sub) && subPlaceholders(sub, {});
        if (!Array.isArray(sub) || sub.length !== 2 || !literal(sub[0])) return false;
        const variables = sub[1];
        if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
          return false;
        }
        const map = variables as Record<string, unknown>;
        return Object.values(map).every(walk) && subPlaceholders(sub[0] as string, map);
      }
      const target = plainReferenceTarget(obj);
      if (target?.attribute === undefined && keys[0] === 'Ref' && target?.id.startsWith('AWS::')) {
        return true;
      }
      if (target === undefined) return false;
      return publicReference(target);
    }
    return keys.every((key) => walk(obj[key]));
  };
  return walk(value) && referencesId;
}

function readsOnlyId(value: unknown, id: string): boolean {
  let other = false;
  let ids = 0;
  const subRefs = (template: string): void => {
    for (const match of template.matchAll(/\$\{([^}!]*)\}/g)) {
      const name = match[1]!.trim();
      if (name === id) ids++;
      else if (name.startsWith(`${id}.`)) other = true;
    }
  };
  const walk = (node: unknown): void => {
    if (other) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === 'Ref') {
      if (obj['Ref'] === id) ids++;
      return;
    }
    if (keys.length === 1 && keys[0] === 'Fn::GetAtt') {
      const target = obj['Fn::GetAtt'];
      const head = Array.isArray(target)
        ? target[0]
        : typeof target === 'string'
          ? target.split('.')[0]
          : undefined;
      if (head === id || typeof head !== 'string') other = true;
      else walk(target);
      return;
    }
    if (keys.length === 1 && keys[0] === 'Fn::Sub') {
      const sub = obj['Fn::Sub'];
      if (typeof sub === 'string') subRefs(sub);
      else if (Array.isArray(sub) && typeof sub[0] === 'string') {
        subRefs(sub[0]);
        walk(sub[1]);
      } else other = true;
      return;
    }
    for (const key of keys) walk(obj[key]);
  };
  walk(value);
  return !other && ids > 0;
}
