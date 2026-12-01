import {
  mentionsDynamicReference,
  recordedSecrecyOf,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { noEchoParameterNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { secretNameNeedlesOf } from '../../../deployment/secret-name-needles.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { secretPhysicalIdSegment } from '../../../provisioning/secret-physical-id.js';
import { isSecretValuedAttribute, isSensitiveAttributeName } from '../../../utils/stringify.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { quotedOrNotShown, rowIdent } from './render.js';

/**
 * go-to-k/cdkd#7445: the `Properties` side of go-to-k/cdkd#7434.
 *
 * A phase-1 IMPORT template carries only the importable resources, and
 * CloudFormation validates every `Ref` / `Fn::GetAtt` / `Fn::Sub` placeholder
 * against the template's own `Resources` ("Unresolved resource dependencies
 * [X] in the Resources block of the template"), whatever the changeset type.
 * So an imported resource whose property reads a resource phase 2 creates (a
 * `Custom::*` resource such as a `BucketDeployment`, a re-created
 * `AWS::IAM::Policy`) or, on the nested path's phase 1A, a nested-stack row,
 * fails the IMPORT after the plan was shown.
 *
 * The intrinsic cannot be dropped: the IMPORT template becomes the stack's
 * template, and when phase 2 fails CloudFormation rolls the imported resource
 * BACK to it, writing whatever phase 1 declared onto the live resource (a
 * dropped environment variable would be removed from the function). So the
 * smallest enclosing intrinsic is replaced by the value cdkd state records at
 * the same position of the imported resource's OWN `properties`: what cdkd
 * sent, which is what CloudFormation resolves the intrinsic to. Phase 2
 * submits the full template, which puts the intrinsic back.
 *
 * Refused instead (before the lock, by {@link phase1ReferenceRefusals}), naming
 * the resource, the property path and the reference:
 * - state records no value at that position (a narrowed or dropped property,
 *   an `Fn::If` that chose `AWS::NoValue`);
 * - the recorded property carries a redaction marker or a `NoEcho` position
 *   (`recordedSecrecyOf` on its top-level key, which errs toward masked);
 * - the referenced record marks the value secret: a credential-carrying
 *   physical id, a credential-named or secret-valued attribute, an attribute
 *   declared `NoEcho` or holding a secret-derived name, one whose recorded
 *   value is masked, or a custom resource's attribute outside
 *   {@link KNOWN_HANDLER_ATTRIBUTES}. A template is readable by `cloudformation:GetTemplate`,
 *   so no secret-derived value is ever written into one.
 */

/** One reference an imported resource's property makes to a resource the IMPORT template leaves out. */
export interface Phase1Reference {
  /** The referenced logical id. */
  target: string;
  /** `Ref`, or the `Fn::GetAtt` attribute name. */
  attribute: string;
}

/** A position of an imported resource whose recorded value phase 1 writes in place of an intrinsic. */
export interface Phase1Substitution {
  logicalId: string;
  /** Property path segments, starting at the top-level property key. */
  path: Array<string | number>;
  references: Phase1Reference[];
}

/** A position phase 1 cannot write, and why. */
export interface Phase1ReferenceRefusal extends Phase1Substitution {
  reason: string;
}

/** The fields of a state record this module reads. */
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

/** A one-key object whose key is `Ref` or an `Fn::` function: CloudFormation evaluates it as a whole. */
function isIntrinsic(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/**
 * A list element that may resolve to nothing (`Fn::If` choosing
 * `AWS::NoValue`, or `AWS::NoValue` itself), shifting the recorded list's
 * indexes against the template's.
 */
function mayVanish(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return Object.hasOwn(value, 'Fn::If') || value['Ref'] === 'AWS::NoValue';
}

/** Whether `value` holds an `Fn::ImportValue` or `Fn::GetStackOutput` at any depth. */
function readsAnotherStack(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAnotherStack);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, child]) =>
      key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput' || readsAnotherStack(child)
  );
}

/** Every `${X}` / `${X.attr}` placeholder of an `Fn::Sub` string, `${!...}` literals excepted. */
function subPlaceholders(text: string): Phase1Reference[] {
  const out: Phase1Reference[] = [];
  for (const m of text.matchAll(/\$\{([^}]*)\}/g)) {
    const inner = m[1]!;
    if (inner.startsWith('!')) continue;
    const dot = inner.indexOf('.');
    out.push(
      dot < 0
        ? { target: inner, attribute: 'Ref' }
        : { target: inner.slice(0, dot), attribute: inner.slice(dot + 1) }
    );
  }
  return out;
}

/**
 * The references in `value` to a logical id `isOmitted` answers true for, in
 * order, duplicates dropped. A `Fn::Sub` placeholder bound by its own variable
 * map is not a resource reference.
 */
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
          for (const ref of subPlaceholders(text)) {
            if (!Object.hasOwn(vars, ref.target)) add(ref);
          }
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
 * The custom-resource attributes whose handler is CDK's own and whose value is
 * never a secret (a type listed here also has its physical id written). A custom resource's `Data` certifies nothing: a handler not
 * answering `NoEcho` leaves no mark in state, and `AwsCustomResource`'s
 * `getResponseField` returns whatever the SDK call answered (an
 * `SSM.getParameter` `WithDecryption` value, a `SecretsManager` secret). So
 * every other custom-resource attribute is refused, as `cdkd orphan` refuses
 * to splice one (`secretDerivedLiveAttribute`).
 */
const KNOWN_HANDLER_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  // `BucketDeployment.deployedBucket`: the destination bucket's ARN.
  'Custom::CDKBucketDeployment': ['DestinationBucketArn'],
};

function servedByKnownHandler(type: string, attribute: string): boolean {
  return Object.hasOwn(KNOWN_HANDLER_ATTRIBUTES, type)
    ? KNOWN_HANDLER_ATTRIBUTES[type]!.includes(attribute)
    : false;
}

/** Why the referenced record marks the value of `ref` secret, or `undefined`. */
function secretReferenceReason(records: Records, ref: Phase1Reference): string | undefined {
  const raw = Object.hasOwn(records, ref.target) ? records[ref.target] : undefined;
  if (!isPlainObject(raw)) return 'cdkd state holds no record of the referenced resource';
  const record = raw as RecordLike;
  if (secretPhysicalIdSegment(record.resourceType, record.physicalId) !== undefined) {
    return "the referenced resource's identifier is a credential";
  }
  // Every type-keyed arm below needs the type: refuse rather than skip them.
  if (typeof record.resourceType !== 'string') return 'the referenced record has no resource type';
  const type = record.resourceType;
  const customOutsideKnown =
    isCustomResourceType(type) && !Object.hasOwn(KNOWN_HANDLER_ATTRIBUTES, type);
  // A name minted from a secret (go-to-k/cdkd#3869): its record keeps it
  // log-masked only, and a template is no log. Its ARN and other attributes
  // spell it too.
  const needles = secretNameNeedlesOf(ref.target, record, undefined);
  if (needles !== undefined && needles.size > 0) {
    return "the referenced resource's name is derived from a secret";
  }
  if (ref.attribute === 'Ref') {
    // A custom resource's physical id is its handler's answer too
    // (`PhysicalResourceId.fromResponse(...)` on an `AwsCustomResource`).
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
 * Why the recorded value at `path` of `record` must not be written, or
 * `undefined`. The record's provenance answers for a record this cdkd wrote;
 * the TEMPLATE answers for one an older cdkd wrote before it positioned
 * `NoEcho` values (`noEchoLeaves`, v11) or redacted references: a top-level
 * property whose template reads a `NoEcho` parameter or a dynamic reference
 * is refused whatever the record says.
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

/**
 * The phase-1 copy of one resource's `Properties`, each smallest enclosing
 * intrinsic that reads an omitted resource replaced by the recorded value at
 * the same position. An object descends key by key; a list descends element
 * by element only when the record holds a list of the same length and no
 * element may have resolved to nothing ({@link mayVanish}), else it is
 * replaced whole.
 */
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
    // Another stack's output: its producer's record is not loaded here, so a
    // secret-derived name in it (go-to-k/cdkd#3869) cannot be classified.
    if (reason === undefined && readsAnotherStack(template)) {
      reason = "reads another stack's output, which cdkd cannot classify here";
    }
    // Every resource the replaced expression reads is judged, the imported
    // ones beside the omitted one included: the recorded value spells them all
    // (a credential attribute of an imported resource is kept unmasked).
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

/** `Environment.Variables.X` / `Policies[0]`, each key through `rowIdent`. */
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

/** A refusal beside the template `Type` of its resource. */
export type TypedPhase1ReferenceRefusal = Phase1ReferenceRefusal & { resourceType: string };

/** One line per refusal, for the plan's refusal block. */
export function renderPhase1ReferenceRefusal(refusal: TypedPhase1ReferenceRefusal): string {
  return (
    `  - ${rowIdent(refusal.logicalId)} (${rowIdent(refusal.resourceType)}): ` +
    `${renderPropertyPath(refusal.path)} reads ` +
    `${refusal.references.map(renderReference).join(', ')}, which the phase-1 IMPORT template ` +
    `leaves out, and cdkd cannot write the recorded value in its place: ${refusal.reason}`
  );
}

/** One line per substitution, naming positions and references, never a value. */
export function renderPhase1Substitution(substitution: Phase1Substitution): string {
  return (
    `  ${rowIdent(substitution.logicalId)}: ${renderPropertyPath(substitution.path)} ` +
    `(reads ${substitution.references.map(renderReference).join(', ')})`
  );
}

/** The `NoEcho` parameter names `template` declares. */
export function noEchoParametersOf(template: Record<string, unknown>): ReadonlySet<string> {
  return noEchoParameterNamesOf(template as Pick<CloudFormationTemplate, 'Parameters'>);
}

/** The resources of `template` the phase-1 template omits, as a predicate. */
export function omittedFromPhase1(
  template: Record<string, unknown>,
  kept: { has(logicalId: string): boolean }
): (logicalId: string) => boolean {
  const resources = template['Resources'];
  const all = isPlainObject(resources) ? resources : {};
  return (logicalId) => Object.hasOwn(all, logicalId) && !kept.has(logicalId);
}

/**
 * The keys of a nested-stack row Phase 1B replaces before submitting it
 * (`injectRetainAndRewriteTemplateUrl`: the uploaded child template, and the
 * child's live tags, which always include the `cdkd:nested-export-flip` tag
 * every child is given before its parent's Phase 1B), so the pre-flight does
 * not judge the synthesized values there.
 */
const ROW_KEYS_REWRITTEN_BY_PHASE_1B = ['TemplateURL', 'Tags'];

/** What the phase-1 templates will write in place of references, and what they cannot. */
export interface Phase1ReferencePlan {
  substitutions: Phase1Substitution[];
  refusals: TypedPhase1ReferenceRefusal[];
}

/**
 * Every position of the phase-1 templates cdkd will write, or cannot
 * (go-to-k/cdkd#7445), asked before any change set (and, on the single-stack
 * path, before the lock) so the export stops before any AWS write, and a
 * `--dry-run` lists both. The leaf imports are judged against a template
 * carrying only them (the single-stack IMPORT, the nested path's Phase 1A,
 * whose copies Phase 1B repeats verbatim); the nested-stack rows Phase 1B adds
 * back are judged against the imports plus the rows.
 */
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

/** {@link phase1ReferencePlan}'s refusals alone. */
export function phase1ReferenceRefusals(
  template: Record<string, unknown>,
  importedLogicalIds: readonly string[],
  records: Records,
  nestedRowLogicalIds: readonly string[] = []
): TypedPhase1ReferenceRefusal[] {
  return phase1ReferencePlan(template, importedLogicalIds, records, nestedRowLogicalIds).refusals;
}

/** The info block naming each substituted position (never a value). */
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

/** The refusal block {@link phase1ReferenceRefusals} found, as one error message. */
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

/**
 * The pre-flight both export paths run (go-to-k/cdkd#7445): throw the refusal
 * block, else return what phase 1 will write, listing it when `listOnDryRun`
 * (a real run lists it as it builds the template). `label` prefixes both, for
 * a nested tree.
 */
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

/** The prefix naming a nested tree's stack in {@link preflightPhase1References}'s lines. */
export function phase1StackLabel(cdkdStackName: string): string {
  return safeMsg`Stack ${quotedOrNotShown(cdkdStackName)}: `;
}
