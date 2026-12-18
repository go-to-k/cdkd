import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, StackState } from '../types/state.js';
import type { SyntheticCreateOnly, SyntheticReads } from '../analyzer/diff-calculator/shared.js';
import {
  ReplacementRulesRegistry,
  type ReplacementSiblings,
} from '../analyzer/replacement-rules.js';
import { TemplateParser } from '../analyzer/template-parser.js';
import { getCreateOnlyPropertyPaths, valueAtPath } from '../provisioning/create-only-properties.js';
import { tryGetTopLevelWriteOnlyProperties } from '../provisioning/write-only-properties.js';
import { plainIdentOr, safeMsg } from '../utils/display-safe.js';
import { isSecretCapableGetAtt } from '../utils/stringify.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from './retryable-errors.js';
import { reverseReplacementRewrittenNameTypes } from './replacement-name-holder.js';
import { explicitNamePropertyFor } from '../provisioning/resource-name.js';
import {
  isStatefulRecreateTargetForReplace,
  type StatefulReason,
} from '../provisioning/stateful-types.js';

/** A same-stack resource the recreate of a target replaces when the target's id moves. */
export interface RecreateTargetReplacedReader {
  logicalId: string;
  /** The STATE record's type: the resource being destroyed is the recorded one. */
  resourceType: string;
  /** The replaced resource it reads: a recreate target, or a reader replaced in turn. */
  reads: string;
  /** Its create-only properties holding that reference. */
  properties: string[];
  /**
   * The mid-deploy stateful verdict of the replaced resource, or `null` when it
   * holds no data, or when `UpdateReplacePolicy: Retain` keeps the old one.
   */
  statefulReason: StatefulReason;
}

/**
 * go-to-k/cdkd#4383: the same-stack resources a `--recreate-via-*` deploy
 * REPLACES besides its targets, found before anything is touched.
 *
 * The diff promotes every `Ref` / `Fn::GetAtt` reader of a recreate target as
 * it promotes the readers of a property-driven replacement. A reader whose
 * referencing property is create-only is then itself replaced whenever the
 * recreate gives the target a new physical id (an AWS-assigned one always
 * moves), and its own readers in turn. This walks the same edges and asks the
 * same question the diff's synthetic changes ask ({@link createOnlyCeilingOf}):
 * the replacement registry with no values, and, for a property the registry
 * does not classify, a create-only path of the CFn schema (a nested one when
 * the value at it holds the target, go-to-k/cdkd#8609) — write-only too only
 * when the value holds the replaced resource through public references only
 * ({@link holdsOnlyPlainReferencesTo}).
 *
 * Whether the id actually moves is known for certain only once the target is
 * recreated. A target whose fixed, literal name IS its recorded physical id
 * keeps it ({@link recreateKeepsPhysicalId}), so a reader holding only its id
 * (`Ref`, `${Id}`) is not replaced: the engine lowers that replacement to an
 * in-place update (go-to-k/cdkd#3662). A reader of one of its attributes, and
 * every reader of any other target, is listed as replaced IF the id changes
 * (fail-safe). The confirmation prompt names
 * them, and `refuseStatefulReplacedReaders` refuses a stateful one without
 * `--force-stateful-recreation` after the diff and before any provider call,
 * rather than once the target is destroyed.
 *
 * Only REPLACEMENT edges are followed. The diff also promotes along in-place
 * edges (a custom resource reading a target is updated, and its `Data` may
 * move), so a stateful resource holding such a value in a create-only
 * property is not found here; the engine's own guard still refuses it, mid-
 * deploy.
 *
 * Only a reader with a state record counts: one this deploy creates has
 * nothing to replace. The targets themselves are not listed; they are
 * validated and shown on their own.
 */
export async function findReplacedReadersOfRecreateTargets(input: {
  template: CloudFormationTemplate;
  state: StackState;
  targetIds: ReadonlyArray<string>;
  /**
   * The deploy's evaluated conditions. Given, a resource whose `Condition` is
   * false is not in this deploy (the diff DELETEs it), and each `Fn::If` reads
   * only its taken arm, so a reference on the untaken arm is no edge: the
   * engine's own refusal passes them, as the engine diffs exactly that. Absent
   * (the confirmation prompt, which runs before parameters are resolved),
   * every resource and both arms count, so the list can only over-name.
   */
  conditions?: Readonly<Record<string, boolean>>;
}): Promise<RecreateTargetReplacedReader[]> {
  const conditions = input.conditions;
  // Null prototype: a template-controlled `__proto__` id must index like any
  // other, never reach the inherited setter and drop out of the walk.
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
  // Targets whose physical id survives the recreate. Only their id does: an
  // attribute a fixed-name recreate still changes (a table's `StreamArn`, a
  // database's `Endpoint`) is not covered, so the exclusion is per reference,
  // below, and only a `Ref` is skipped.
  const stableTargets = new Set(
    [...targets].filter((id) => recreateKeepsPhysicalId(resources[id]!, recordOf(id)!))
  );

  const parser = new TemplateParser();
  const rules = new ReplacementRulesRegistry();
  // referencedId -> (readerId -> top-level property keys referencing it)
  const readersOf = new Map<string, Map<string, Set<string>>>();
  // referencedId -> (readerId -> the property keys that read it ONLY through
  // its id: `Ref`, or `${Id}` in an `Fn::Sub`)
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

  // Per type: the create-only shape the diff's synthetic ceilings read
  // ({@link createOnlyCeilingOf}), so this list asks exactly their question.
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
        writeOnlyThroughReferences: true,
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
        // A target that keeps its id moves nothing a bare id reference reads.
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
        // Exactly the engine's replacement guard: a `Retain` replace policy
        // keeps the old resource and its data.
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

/**
 * The pre-flight refusal for a stateful replaced reader without
 * `--force-stateful-recreation`: the message the engine's
 * `STATEFUL_REPLACE_BLOCKED` guard would raise mid-deploy, after the target
 * had already been destroyed and recreated. `undefined` when nothing is
 * refused.
 */
export function renderStatefulReplacedReadersRefusal(
  readers: ReadonlyArray<RecreateTargetReplacedReader>,
  forceStatefulRecreation: boolean,
  /** go-to-k/cdkd#7079: the flag that named the targets. */
  targetFlag: '--recreate-via-*' | '--replace-resource' = '--recreate-via-*'
): string | undefined {
  if (forceStatefulRecreation) return undefined;
  const blocked = readers.filter((r) => r.statefulReason !== null);
  if (blocked.length === 0) return undefined;
  const recreate = targetFlag === '--recreate-via-*';
  return [
    `A ${targetFlag} target is read through a create-only property of a stateful resource, ` +
      `which is replaced when the ${recreate ? 'recreate' : 'replacement'} gives the target a new physical id:`,
    // Template-controlled ids, one line each: a newline in one cannot forge a
    // row of the refusal.
    ...blocked.map(
      (r) =>
        safeMsg`  - ${r.logicalId} (${shownType(r.resourceType)}) reads ${r.reads} via ${r.properties.join(', ')}`
    ),
    `Re-run with --force-stateful-recreation to confirm the data loss, or drop the ${recreate ? 'recreate flag' : 'flag'}. ` +
      'Nothing was changed.',
  ].join('\n');
}

/**
 * A STATE record's type as printed: chosen by a state-bucket writer, so any
 * type that is not a plain identifier is described rather than echoed
 * (go-to-k/cdkd#4165).
 */
export function shownType(resourceType: string): string {
  return plainIdentOr(resourceType, 'a resource type that is not a plain identifier');
}

/**
 * The deploy engine's refusal, after the diff and before any provider call,
 * of a stateful resource the recreate would REPLACE without
 * `--force-stateful-recreation` (go-to-k/cdkd#4383). Raised there, on the
 * condition-evaluated template the engine diffs, rather than mid-deploy, where
 * the replacement guard fires only after the target was already destroyed and
 * recreated. `--dry-run` reports it too.
 */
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
  // `markNonRetryable`, as the engine's sibling refusals: the verdict comes
  // from a flag and the template, which no retry changes, and the message
  // carries template-controlled ids the substring-matching classifiers read.
  if (refusal !== undefined) {
    throw markNonRetryable(new CdkdError(refusal, 'STATEFUL_REPLACE_BLOCKED'));
  }
}

/**
 * `value` with every `Fn::If` replaced by the arm its condition takes. A
 * condition missing from the bag keeps the whole `Fn::If`, so both arms still
 * count.
 */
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
  // Null prototype, as above: a `__proto__` key would otherwise be lost to the
  // inherited setter, and a reference under it with it.
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(obj)) out[key] = takenFnIfArms(item, conditions);
  return out;
}

/**
 * Is the target's physical id known to survive its recreate? True only where
 * it provably does: the type's physical id is its name, the template fixes
 * that name as a literal, and the record's physical id IS that literal (a
 * fixed-name Lambda function or parameter). A type whose provider rewrites the
 * sent name (IAM, ELBv2), a computed or generated name, or any other id
 * answers false, so its readers stay listed and refused (fail-safe). Only a
 * reference to a stable target's id ({@link readsOnlyId}) is left alone, as
 * the engine lowers its replacement ceiling once it sees the unchanged id
 * (go-to-k/cdkd#3662); an attribute may still move, so a `Fn::GetAtt` of it
 * keeps its reader listed and refused.
 */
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
  return typeof name === 'string' && name !== '' && record.physicalId === name;
}

/**
 * A type's create-only shape as the synthetic ceilings read it
 * ({@link createOnlyCeilingOf}): its whole-property keys, the nested paths of
 * every other key (go-to-k/cdkd#8609), and the keys whose value may be a
 * fresh `NoEcho` one (write-only; `'all'` when that list is unknown). The
 * write-only list is asked only when the type has a create-only path.
 */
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

/**
 * The replacement ceiling of a promoted reader's property, which the engine
 * may lower once it has resolved the value (go-to-k/cdkd#3662). The diff's
 * synthetic changes and the `--recreate-via-*` reader list both ask it.
 *
 * The registry answers first, with `undefined` old / new values. Where the
 * registry has no opinion on the property, the CFn schema decides, as in the
 * ordinary diff (go-to-k/cdkd#3803):
 *
 * - A WHOLE-property create-only path raises the ceiling.
 * - A NESTED create-only path (`ComputeResources.SpotIamFleetRole`) raises it
 *   only when the template value AT that path references one of
 *   `reads.upstreams` (go-to-k/cdkd#8609), marked `nestedCreateOnlyCeiling`:
 *   the engine then compares the resolved value at the nested paths, never
 *   the whole property, so a moved MUTABLE sibling never replaces a resource
 *   CloudFormation updates in place. A path the template value cannot be
 *   walked to (an intrinsic above it, a `*` list) raises none here; the
 *   engine's resolved check decides it.
 * - A WRITE-ONLY create-only property (or any, when the write-only list is
 *   unknown) raises none, unless `reads.writeOnlyThroughReferences` and the
 *   value at the path holds one of the upstreams through public references
 *   only (go-to-k/cdkd#4701, #8603, #8609, {@link holdsOnlyPlainReferencesTo}).
 */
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
  const publicReferences = (value: unknown): boolean =>
    reads.writeOnlyThroughReferences &&
    reads.upstreams.some((id) => holdsOnlyPlainReferencesTo(value, id, reads.typeOf));
  if (createOnly.whole.has(propKey)) {
    return { requiresReplacement: confirmable || publicReferences(reads.value) };
  }
  for (const path of createOnly.nested?.get(propKey) ?? []) {
    const at = valueAtPath(reads.value, path.slice(1));
    if (!at.resolved || at.value === undefined) continue;
    const held = extractReferences(at.value);
    if (!reads.upstreams.some((id) => held.has(id))) continue;
    if (confirmable || publicReferences(at.value)) {
      return { requiresReplacement: true, nestedCreateOnlyCeiling: true };
    }
  }
  return { requiresReplacement: false };
}

/**
 * Is `value` exactly `{ Ref: id }`, or exactly a `Fn::GetAtt` of `id` (either
 * spelling) whose producer `type` is neither a custom resource nor a nested
 * stack? go-to-k/cdkd#4701: such a create-only property of a replaced
 * resource's reader is a replacement ceiling even when the schema also lists it
 * WRITE-ONLY (`AWS::ApplicationAutoScaling::ScalingPolicy.ScalingTargetId`).
 * The write-only exclusion (go-to-k/cdkd#3803) is for a fresh `NoEcho` value,
 * which the engine can confirm only by reading AWS, and AWS never returns a
 * write-only property. A plain reference resolves to the replaced resource's
 * id or attribute, which the engine compares with the record instead. A custom
 * resource's `Data` or a nested stack's `Outputs` may be a `NoEcho` value, and
 * any other shape (a `Fn::Join` building a `{{resolve:...}}` dynamic
 * reference, an `Fn::If`) may embed a secret, so those keep the exclusion.
 */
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

/**
 * The id a node of a property value references, when the node is exactly a
 * `Ref` / `Fn::GetAtt` ({@link isPlainReferenceTo}'s shape); `undefined` for
 * any other node.
 */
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
 * {@link isPlainReferenceTo}, or a literal object / array whose every
 * intrinsic is such a plain reference to a template resource, at least one of
 * them to `id` (go-to-k/cdkd#8603: `KinesisStreamSourceConfiguration`
 * holds the replaced stream as `{ KinesisStreamARN: { Fn::GetAtt } }`). The
 * #3803 write-only exclusion guards a value that may be a fresh `NoEcho` one;
 * such a value has none: every leaf is a literal or a resource's id or
 * attribute, which the engine compares with the record.
 *
 * go-to-k/cdkd#8609: a `Fn::Join` (a literal delimiter and a literal list) or
 * a `Fn::Sub` (either form) is admitted too when every part is one of those:
 * a literal, a pseudo parameter (`AWS::Region`), a plain reference to a
 * template resource, or a `${Id}` / `${Id.Attr}` of one (a `formatArn`-built
 * ARN). Its value is built from public parts only, so the engine compares it
 * with the record as it compares a bare reference.
 *
 * Any other intrinsic (`Fn::If`, `Fn::Select`, `Fn::ImportValue`, a template
 * parameter's `Ref` or `${Param}`), a `Fn::GetAtt` that may be a secret
 * ({@link isSecretCapableGetAtt}: a credential attribute, a custom resource,
 * a nested stack's output), or a string holding a `{{resolve:` dynamic
 * reference keeps the exclusion.
 */
export function holdsOnlyPlainReferencesTo(
  value: unknown,
  id: string,
  typeOf: (logicalId: string) => string | undefined
): boolean {
  if (isPlainReferenceTo(value, id, typeOf(id))) return true;
  if (value === null || typeof value !== 'object') return false;
  let referencesId = false;
  // A reference to a template resource whose value is public: its id, or an
  // attribute no reader may treat as a secret.
  const publicReference = (target: { id: string; attribute?: string }): boolean => {
    const type = typeOf(target.id);
    // A resource of the template only: a parameter's `Ref` may be `NoEcho`.
    if (type === undefined) return false;
    if (target.attribute !== undefined) {
      if (!isPlainReferenceTo({ 'Fn::GetAtt': [target.id, target.attribute] }, target.id, type)) {
        return false;
      }
      // A credential attribute (`SecretAccessKey`, `ClientSecret`) is a value
      // the engine cannot confirm under a write-only property either.
      if (isSecretCapableGetAtt(type, target.attribute)) return false;
    }
    if (target.id === id) referencesId = true;
    return true;
  };
  const literal = (text: unknown): boolean =>
    typeof text === 'string' && !text.includes('{{resolve:');
  // `Fn::Sub`'s `${Name}` / `${Name.Attr}` placeholders; `${!...}` is literal.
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
      // A pseudo parameter (`AWS::Region`) is never a `NoEcho` value.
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

/**
 * Does `value` reference `id` ONLY through its physical id: `{ Ref: id }` or a
 * bare `${id}` in an `Fn::Sub` template? Any `Fn::GetAtt` of it, a
 * `${id.Attr}`, or a shape this walk does not model answers false, so the
 * reference counts as one that can move (fail-safe).
 */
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
