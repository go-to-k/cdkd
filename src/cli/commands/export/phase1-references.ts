import {
  mentionsDynamicReference,
  recordedSecrecyOf,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { subTarget } from '../../../utils/sub-target.js';
import { noEchoParameterNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { secretNameNeedlesOf } from '../../../deployment/secret-name-needles.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { secretPhysicalIdSegment } from '../../../provisioning/secret-physical-id.js';
import { isSecretValuedAttribute, isSensitiveAttributeName } from '../../../utils/stringify.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { quotedOrNotShown, rowIdent } from './render.js';

/**
 * The IMPORT template becomes the stack's and rollback applies it live: substitute recorded
 * values, never drop a reference, and refuse secret-derived ones.
 */

export interface Phase1Reference {
  target: string;
  attribute: string;
}

export interface Phase1Substitution {
  logicalId: string;
  path: Array<string | number>;
  references: Phase1Reference[];
}

export interface Phase1ReferenceRefusal extends Phase1Substitution {
  reason: string;
}

interface RecordLike {
  resourceType?: unknown;
  physicalId?: unknown;
  properties?: unknown;
  attributes?: unknown;
  noEchoLeaves?: unknown;
  noEchoAttributeNames?: unknown;
  maskedPropertyFingerprints?: unknown;
  secretNamedAttributes?: unknown;
}

type Records = Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIntrinsic(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/**
 * A list element that may resolve to AWS::NoValue shifts recorded list indexes against the
 * template's.
 */
function mayVanish(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return Object.hasOwn(value, 'Fn::If') || value['Ref'] === 'AWS::NoValue';
}

function readsAnotherStack(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAnotherStack);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, child]) =>
      key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput' || readsAnotherStack(child)
  );
}

function subPlaceholders(text: string, bound: ReadonlySet<string>): Phase1Reference[] {
  const out: Phase1Reference[] = [];
  for (const m of text.matchAll(/\$\{([^}]*)\}/g)) {
    const inner = m[1]!;
    const target = subTarget(inner, bound);
    if (target)
      out.push({ target, attribute: target === inner ? 'Ref' : inner.slice(target.length + 1) });
  }
  return out;
}

function omittedReferences(
  value: unknown,
  isOmitted: (logicalId: string) => boolean
): Phase1Reference[] {
  const found: Phase1Reference[] = [];
  const seen = new Set<string>();
  const add = (ref: Phase1Reference): void => {
    if (!isOmitted(ref.target)) return;
    const key = JSON.stringify([ref.target, ref.attribute]);
    if (seen.has(key)) return;
    seen.add(key);
    found.push(ref);
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isPlainObject(node)) return;
    const keys = Object.keys(node);
    if (keys.length === 1) {
      const arg = node[keys[0]!];
      if (keys[0] === 'Ref' && typeof arg === 'string') {
        add({ target: arg, attribute: 'Ref' });
        return;
      }
      if (keys[0] === 'Fn::GetAtt') {
        if (Array.isArray(arg) && typeof arg[0] === 'string') {
          add({ target: arg[0], attribute: typeof arg[1] === 'string' ? arg[1] : '' });
          walk(arg.slice(1));
          return;
        }
        if (typeof arg === 'string' && arg.indexOf('.') > 0) {
          const dot = arg.indexOf('.');
          add({ target: arg.slice(0, dot), attribute: arg.slice(dot + 1) });
          return;
        }
      }
      if (keys[0] === 'Fn::Sub') {
        const text = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
        const vars = Array.isArray(arg) && isPlainObject(arg[1]) ? arg[1] : {};
        if (typeof text === 'string') {
          for (const ref of subPlaceholders(text, new Set(Object.keys(vars)))) add(ref);
        }
        if (Array.isArray(arg)) walk(arg.slice(1));
        return;
      }
    }
    for (const key of keys) walk(node[key]);
  };
  walk(value);
  return found;
}

/**
 * Never add an attribute that can be secret: custom-resource Data is unmarked in state, and
 * templates are readable via GetTemplate.
 */
const KNOWN_HANDLER_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  'Custom::CDKBucketDeployment': ['DestinationBucketArn'],
};

function servedByKnownHandler(type: string, attribute: string): boolean {
  return Object.hasOwn(KNOWN_HANDLER_ATTRIBUTES, type)
    ? KNOWN_HANDLER_ATTRIBUTES[type]!.includes(attribute)
    : false;
}

function secretReferenceReason(records: Records, ref: Phase1Reference): string | undefined {
  const raw = Object.hasOwn(records, ref.target) ? records[ref.target] : undefined;
  if (!isPlainObject(raw)) return 'cdkd state holds no record of the referenced resource';
  const record = raw as RecordLike;
  if (secretPhysicalIdSegment(record.resourceType, record.physicalId) !== undefined) {
    return "the referenced resource's identifier is a credential";
  }
  if (typeof record.resourceType !== 'string') return 'the referenced record has no resource type';
  const type = record.resourceType;
  const customOutsideKnown =
    isCustomResourceType(type) && !Object.hasOwn(KNOWN_HANDLER_ATTRIBUTES, type);
  const needles = secretNameNeedlesOf(ref.target, record, undefined);
  if (needles !== undefined && needles.size > 0) {
    return "the referenced resource's name is derived from a secret";
  }
  if (ref.attribute === 'Ref') {
    // A custom resource's physical id is also handler output, so it may be secret.
    return customOutsideKnown
      ? "a custom resource's physical id is whatever its handler returned, and only those " +
          'of handlers cdkd knows are written'
      : undefined;
  }
  if (ref.attribute === '') return 'the attribute name is not a literal';
  const attribute = ref.attribute;
  const top = attribute.split('.')[0]!;
  if (isSensitiveAttributeName(attribute) || isSecretValuedAttribute(type, attribute)) {
    return 'the attribute is credential-bearing';
  }
  if (isCustomResourceType(type) && !servedByKnownHandler(type, attribute)) {
    return (
      "a custom resource's attribute is whatever its handler returned (an AwsCustomResource " +
      'can return a decrypted parameter or secret), and only the attributes of handlers cdkd ' +
      'knows are written'
    );
  }
  const names = record.secretNamedAttributes;
  if (Array.isArray(names) && (names.includes(attribute) || names.includes(top))) {
    return 'the attribute holds a secret-derived name';
  }
  for (const key of new Set([attribute, top])) {
    if (recordedSecrecyOf(record, { field: 'attributes', key }) !== 'clear') {
      return 'cdkd state records the attribute as secret-derived, or cannot tell';
    }
  }
  return undefined;
}

/**
 * The template check also covers older records that predate NoEcho positions (v11) or reference
 * redaction.
 */
function ownPositionRefusal(
  record: RecordLike,
  path: Array<string | number>,
  templateProperty: unknown,
  noEchoParameters: ReadonlySet<string>
): string | undefined {
  const top = path[0];
  if (typeof top !== 'string') return 'the property is not a key of the resource';
  if (recordedSecrecyOf(record, { field: 'properties', key: top }) !== 'clear') {
    return 'cdkd state records the property as secret-derived, or cannot tell';
  }
  if (
    noEchoParameters.size > 0 &&
    omittedReferences(templateProperty, (name) => noEchoParameters.has(name)).length > 0
  ) {
    return 'the property reads a NoEcho parameter';
  }
  if (mentionsDynamicReference(JSON.stringify(templateProperty) ?? '')) {
    return 'the property reads a dynamic reference';
  }
  return undefined;
}

interface WalkOutcome {
  value: unknown;
  substitutions: Phase1Substitution[];
  refusals: Phase1ReferenceRefusal[];
}

export function substitutePhase1References(
  logicalId: string,
  properties: unknown,
  record: unknown,
  records: Records,
  isOmitted: (logicalId: string) => boolean,
  noEchoParameters: ReadonlySet<string>
): WalkOutcome {
  const outcome: WalkOutcome = { value: properties, substitutions: [], refusals: [] };
  if (omittedReferences(properties, isOmitted).length === 0) return outcome;
  const own: RecordLike | undefined = isPlainObject(record) ? (record as RecordLike) : undefined;
  const recordedProperties = own?.properties;

  const replace = (
    template: unknown,
    recorded: { present: boolean; value: unknown },
    path: Array<string | number>
  ): unknown => {
    const references = omittedReferences(template, isOmitted);
    let reason: string | undefined;
    if (own === undefined) reason = 'cdkd state holds no record of the resource';
    else if (path.length === 0) reason = 'the whole Properties block is an intrinsic';
    else if (!recorded.present) reason = 'cdkd state records no value at this position';
    reason ??= ownPositionRefusal(
      own!,
      path,
      isPlainObject(properties) ? properties[path[0] as string] : undefined,
      noEchoParameters
    );
    if (reason === undefined && readsAnotherStack(template)) {
      reason = "reads another stack's output, which cdkd cannot classify here";
    }
    // Judge every referenced record, imported ones too: the recorded value spells them all.
    for (const ref of omittedReferences(
      template,
      (id) => isOmitted(id) || Object.hasOwn(records, id)
    )) {
      if (reason !== undefined) break;
      reason = secretReferenceReason(records, ref);
    }
    if (reason !== undefined) {
      outcome.refusals.push({ logicalId, path, references, reason });
      return template;
    }
    outcome.substitutions.push({ logicalId, path, references });
    return recorded.value;
  };

  const walk = (
    template: unknown,
    recorded: { present: boolean; value: unknown },
    path: Array<string | number>
  ): unknown => {
    if (omittedReferences(template, isOmitted).length === 0) return template;
    if (isIntrinsic(template)) return replace(template, recorded, path);
    if (Array.isArray(template)) {
      const list = recorded.value;
      if (
        recorded.present &&
        Array.isArray(list) &&
        list.length === template.length &&
        !template.some(mayVanish)
      ) {
        return template.map((item, i) =>
          walk(item, { present: true, value: list[i] }, [...path, i])
        );
      }
      return replace(template, recorded, path);
    }
    if (isPlainObject(template)) {
      const bag = recorded.value;
      if (!recorded.present || !isPlainObject(bag)) return replace(template, recorded, path);
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(template)) {
        const present = Object.hasOwn(bag, key);
        out[key] = walk(child, { present, value: present ? bag[key] : undefined }, [...path, key]);
      }
      return out;
    }
    return template;
  };

  outcome.value = walk(
    properties,
    { present: own !== undefined && isPlainObject(recordedProperties), value: recordedProperties },
    []
  );
  return outcome;
}

export function renderPropertyPath(path: ReadonlyArray<string | number>): string {
  if (path.length === 0) return 'Properties';
  return path
    .map((seg, i) =>
      typeof seg === 'number' ? `[${seg}]` : `${i === 0 ? '' : '.'}${rowIdent(seg)}`
    )
    .join('');
}

function renderReference(ref: Phase1Reference): string {
  return ref.attribute === 'Ref'
    ? `Ref ${rowIdent(ref.target)}`
    : `${rowIdent(ref.target)}.${displayIdent(ref.attribute)}`;
}

export type TypedPhase1ReferenceRefusal = Phase1ReferenceRefusal & { resourceType: string };

export function renderPhase1ReferenceRefusal(refusal: TypedPhase1ReferenceRefusal): string {
  return (
    `  - ${rowIdent(refusal.logicalId)} (${rowIdent(refusal.resourceType)}): ` +
    `${renderPropertyPath(refusal.path)} reads ` +
    `${refusal.references.map(renderReference).join(', ')}, which the phase-1 IMPORT template ` +
    `leaves out, and cdkd cannot write the recorded value in its place: ${refusal.reason}`
  );
}

export function renderPhase1Substitution(substitution: Phase1Substitution): string {
  return (
    `  ${rowIdent(substitution.logicalId)}: ${renderPropertyPath(substitution.path)} ` +
    `(reads ${substitution.references.map(renderReference).join(', ')})`
  );
}

export function noEchoParametersOf(template: Record<string, unknown>): ReadonlySet<string> {
  return noEchoParameterNamesOf(template as Pick<CloudFormationTemplate, 'Parameters'>);
}

export function omittedFromPhase1(
  template: Record<string, unknown>,
  kept: { has(logicalId: string): boolean }
): (logicalId: string) => boolean {
  const resources = template['Resources'];
  const all = isPlainObject(resources) ? resources : {};
  return (logicalId) => Object.hasOwn(all, logicalId) && !kept.has(logicalId);
}

/** Phase 1B replaces TemplateURL and Tags on nested rows, so the pre-flight does not judge them. */
const ROW_KEYS_REWRITTEN_BY_PHASE_1B = ['TemplateURL', 'Tags'];

export interface Phase1ReferencePlan {
  substitutions: Phase1Substitution[];
  refusals: TypedPhase1ReferenceRefusal[];
}

export function phase1ReferencePlan(
  template: Record<string, unknown>,
  importedLogicalIds: readonly string[],
  records: Records,
  nestedRowLogicalIds: readonly string[] = []
): Phase1ReferencePlan {
  const plan: Phase1ReferencePlan = { substitutions: [], refusals: [] };
  const resources = template['Resources'];
  if (!isPlainObject(resources)) return plan;
  const noEchoParameters = noEchoParametersOf(template);
  const judge = (
    logicalIds: readonly string[],
    kept: ReadonlySet<string>,
    skippedKeys: readonly string[]
  ): void => {
    const isOmitted = omittedFromPhase1(template, kept);
    for (const logicalId of logicalIds) {
      const resource = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      if (!isPlainObject(resource)) continue;
      const record = Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
      let properties = resource['Properties'];
      if (skippedKeys.length > 0 && isPlainObject(properties)) {
        properties = Object.fromEntries(
          Object.entries(properties).filter(([key]) => !skippedKeys.includes(key))
        );
      }
      const outcome = substitutePhase1References(
        logicalId,
        properties,
        record,
        records,
        isOmitted,
        noEchoParameters
      );
      const resourceType = typeof resource['Type'] === 'string' ? resource['Type'] : '';
      plan.substitutions.push(...outcome.substitutions);
      for (const refusal of outcome.refusals) plan.refusals.push({ ...refusal, resourceType });
    }
  };
  judge(importedLogicalIds, new Set(importedLogicalIds), []);
  judge(
    nestedRowLogicalIds,
    new Set([...importedLogicalIds, ...nestedRowLogicalIds]),
    ROW_KEYS_REWRITTEN_BY_PHASE_1B
  );
  return plan;
}

export function phase1ReferenceRefusals(
  template: Record<string, unknown>,
  importedLogicalIds: readonly string[],
  records: Records,
  nestedRowLogicalIds: readonly string[] = []
): TypedPhase1ReferenceRefusal[] {
  return phase1ReferencePlan(template, importedLogicalIds, records, nestedRowLogicalIds).refusals;
}

export function phase1SubstitutionsMessage(
  substitutions: readonly Phase1Substitution[],
  phase: string
): string {
  return (
    `${phase} writes the value cdkd state records in place of ${substitutions.length} ` +
    `reference(s) to resources its IMPORT template leaves out (phase 2 puts each back):\n` +
    substitutions.map(renderPhase1Substitution).join('\n')
  );
}

export function phase1ReferenceRefusalMessage(
  refusals: readonly TypedPhase1ReferenceRefusal[]
): string {
  return (
    `${refusals.length} property reference(s) block migration:\n` +
    refusals.map(renderPhase1ReferenceRefusal).join('\n') +
    '\nThe phase-1 IMPORT template cannot name a resource phase 2 creates, so cdkd writes the ' +
    'value its state records there instead, and it cannot here. Remove the reference from the ' +
    'resource (or pass the value another way, such as a parameter or a dynamic reference), ' +
    'deploy with cdkd, then export again.'
  );
}

export function preflightPhase1References(args: {
  template: Record<string, unknown>;
  importedLogicalIds: readonly string[];
  records: Records;
  nestedRowLogicalIds?: readonly string[];
  listOnDryRun: boolean;
  label?: string;
  info: (line: string) => void;
}): Phase1Substitution[] {
  const plan = phase1ReferencePlan(
    args.template,
    args.importedLogicalIds,
    args.records,
    args.nestedRowLogicalIds
  );
  const prefix = args.label ?? '';
  if (plan.refusals.length > 0) {
    throw new Error(prefix + phase1ReferenceRefusalMessage(plan.refusals));
  }
  if (args.listOnDryRun && plan.substitutions.length > 0) {
    args.info(prefix + phase1SubstitutionsMessage(plan.substitutions, 'Phase 1'));
  }
  return plan.substitutions;
}

export function phase1StackLabel(cdkdStackName: string): string {
  return safeMsg`Stack ${quotedOrNotShown(cdkdStackName)}: `;
}
