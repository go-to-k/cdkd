import { referenceTokensIn } from '../reference-provenance-record.js';
import {
  markThroughParameter,
  recordReferenceProvenanceEntry,
} from '../secret-redaction/reference-provenance.js';
import {
  inheritedPseudoValue,
  recordInheritedParameterValue,
  recordInheritedPseudoParameters,
  rereadParameterExpression,
  templateRereadsAccountId,
  type ParameterBinding,
} from '../secret-redaction/nested-stack.js';
import { accountIdForReread, effectiveAccountInfoRegion } from './account-drain.js';
import { arrayPairsWhateverDrops } from '../secret-redaction/redact-path.js';
import {
  recordDroppedArrayElements,
  recordTakenIfBranch,
} from '../secret-redaction/resolver-outcomes.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { boundParameterText } from '../../utils/parameter-types.js';
import { markNonRetryable } from '../retryable-errors.js';
import {
  recordLogOnlyParameterValue,
  carryLogOnlyValuesCarriedBy,
  inheritedParameterExpression,
  inheritedRenderedToken,
  withdrawRenderedParameterSpelling,
  carryFreshNoEchoMark,
  recordInheritedParameterRead,
  recordNoEchoParameterFreshValue,
  isNoEchoParameterPlaintext,
  MIN_NEEDLE_LENGTH,
  physicalNameCopiesOf,
  recordPhysicalNameCopy,
  wholeStringLeavesOf,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { carryPaddedPlaintexts } from '../secret-redaction/pairs.js';
import {
  type ResolverContext,
  type ParameterDefinition,
  inheritedSecretsCarriedBy,
  carriedWithRenderedSpelling,
  QUOTABLE_RENDER,
  quotedRender,
} from './support.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { type ResolverMasker, displayMasked } from './masking-display.js';
import { publicNoEchoTokens } from './getatt.js';
import {
  type PseudoParameterName,
  resolvePseudoParameterValue,
} from './pseudo-parameter-values.js';

/**
 * Record a pair only on the resource that resolves the parameter. Pre-seeding every child resource
 * redacts unrelated literals and causes perpetual updates.
 */
export function recordInheritedParameterSecrets(
  resolver: IntrinsicFunctionResolver,
  parameterName: string,
  value: unknown,
  context: ResolverContext
): void {
  const inherited = context.inheritedSecrets;
  const recorded = context.recordedSecretValues;
  // Carry log-only needles before the size test, which reads a bag holding only those as empty.
  if (inherited && recorded) carryLogOnlyValuesCarriedBy(inherited, recorded, value);
  if (recorded) carryPhysicalNameCopiesCarriedBy(context, recorded, value);
  if (inherited && recorded)
    recordInheritedNoEchoListElements(resolver, inherited, recorded, value, context);
  if (!inherited || inherited.size === 0 || !recorded) return;
  const mirror = parameterReadMirrors.get(recorded);
  const declared = declaredParameterNames(context);
  recordInheritedParameterValue(recorded, inherited, parameterName, value, declared);
  if (mirror) recordInheritedParameterValue(mirror, inherited, parameterName, value, declared);
  for (const [plaintext, expression] of carriedWithRenderedSpelling(
    value,
    inherited,
    parameterName
  )) {
    const carried = carriedExpressionFor(inherited, parameterName, value, plaintext, expression);
    recorded.set(plaintext, carried);
    carryPaddedPlaintexts(inherited, recorded, referenceTokensIn(carried));
    if (mirror) carryPaddedPlaintexts(inherited, mirror, referenceTokensIn(carried));
    // A longer text is carried whole, so its short secret has no pair of its own.
    for (const token of referenceTokensIn(carried)) {
      const parentEntry = context.inheritedReferenceProvenance?.get(token);
      if (parentEntry === undefined) continue;
      // Rotating a secret that a parameter holds is no change, so nothing compares its version.
      const held = context.passedParameterClasses?.get(parameterName) === 'held';
      recordReferenceProvenanceEntry(recorded, token, parentEntry, held ? 'literal' : 'read');
      if (parentEntry.throughParameter === true) markThroughParameter(recorded, token);
    }
    recordInheritedParameterRead(recorded, inherited, parameterName);
    if (mirror) recordInheritedParameterRead(mirror, inherited, parameterName);
    carryFreshNoEchoMark(inherited, recorded, plaintext);
  }
}

export async function recordInheritedPseudoParameterValues(
  resolver: IntrinsicFunctionResolver,
  inherited: RecordedSecretValues,
  template: { Resources?: unknown; Outputs?: unknown } | undefined
): Promise<void> {
  if (inherited.size === 0) return;
  const values = new Map<string, unknown>();
  const names: PseudoParameterName[] = ['AWS::Region', 'AWS::Partition', 'AWS::URLSuffix'];
  if (templateRereadsAccountId(template)) names.push('AWS::AccountId');
  for (const name of names) {
    const value = await resolvePseudoParameterValue(name, {
      region: effectiveAccountInfoRegion(resolver.resolverRegion),
      accountId: () => accountIdForReread(resolver.resolverRegion),
    });
    if (value !== undefined) values.set(name, value);
  }
  recordInheritedPseudoParameters(inherited, values);
}

function declaredParameterNames(context: ResolverContext): ReadonlySet<string> | undefined {
  const declared: unknown = context.template?.Parameters;
  if (declared === null || typeof declared !== 'object') return undefined;
  let names = declaredNamesCache.get(declared);
  if (names === undefined) {
    names = new Set(Object.keys(declared));
    declaredNamesCache.set(declared, names);
  }
  return names;
}
const declaredNamesCache = new WeakMap<object, ReadonlySet<string>>();

const parameterReadMirrors = new WeakMap<RecordedSecretValues, RecordedSecretValues>();

/** Must be registered before the pass resolves anything, or reads are missing from the persist bag. */
export function mirrorInheritedParameterReads(
  passSecrets: RecordedSecretValues,
  persistSecrets: RecordedSecretValues
): void {
  if (passSecrets !== persistSecrets) parameterReadMirrors.set(passSecrets, persistSecrets);
}

export function recordTakenIfBranchIn(
  context: ResolverContext,
  source: object,
  tookTrueBranch: boolean
): void {
  const recorded = context.recordedSecretValues;
  if (recorded === undefined) return;
  recordTakenIfBranch(recorded, source, tookTrueBranch);
  const mirror = parameterReadMirrors.get(recorded);
  if (mirror) recordTakenIfBranch(mirror, source, tookTrueBranch);
}

export function recordDroppedArrayElementsIn(
  context: ResolverContext,
  source: readonly unknown[],
  dropped: readonly number[]
): void {
  const recorded = context.recordedSecretValues;
  if (recorded === undefined) return;
  recordDroppedArrayElements(recorded, source, dropped);
  const mirror = parameterReadMirrors.get(recorded);
  if (mirror) recordDroppedArrayElements(mirror, source, dropped);
}

function carryPhysicalNameCopiesCarriedBy(
  context: ResolverContext,
  recorded: RecordedSecretValues,
  value: unknown
): void {
  const names =
    context.inheritedPhysicalNameCopies ??
    (context.inheritedSecrets && physicalNameCopiesOf.get(context.inheritedSecrets));
  if (names === undefined || names.size === 0) return;
  const leaves = [...wholeStringLeavesOf(value)];
  for (const name of names) {
    if (leaves.some((leaf) => leaf.includes(name))) recordPhysicalNameCopy(recorded, name);
  }
}

function carriedExpressionFor(
  inherited: RecordedSecretValues,
  parameterName: string,
  value: unknown,
  plaintext: string,
  survivor: string
): string {
  const own = inheritedParameterExpression(inherited, parameterName, plaintext);
  if (typeof own === 'string') return own;
  return inheritedRenderedToken(inherited, parameterName, value, plaintext) ?? survivor;
}

/**
 * Run before the child's diff binding or resource resolution; reads are found statically so
 * resolution order never decides the result.
 */
export function poisonRenderedSpellingsCollidingIn(
  template: { Resources?: unknown; Outputs?: unknown } | undefined,
  parameterValues: Record<string, unknown>,
  inherited: RecordedSecretValues | undefined
): void {
  if (!inherited || inherited.size === 0 || template === undefined) return;
  const names = new Set(Object.keys(parameterValues));
  if (names.size < 2) return;
  const groups: ReadsGroupPart[][] = [];
  if (template.Resources !== null && typeof template.Resources === 'object') {
    for (const resource of Object.values(template.Resources as Record<string, unknown>)) {
      groups.push([{ node: resource, mode: 'resource' }]);
    }
  }
  if (template.Outputs !== undefined) groups.push(outputsGroupParts(template.Outputs));
  const bind = (name: string): { value: unknown } | undefined =>
    Object.hasOwn(parameterValues, name) ? { value: parameterValues[name] } : undefined;
  const withdrawn = new Set<string>();
  for (;;) {
    const readsByGroup = groups
      .map((parts) => {
        const reads = new Map<string, boolean>();
        for (const { node, mode } of parts) {
          const reread = mode === 'slot' ? undefined : { bind, inherited };
          for (const [name, slotRead] of parameterReadsOf(node, names, reread, mode !== 'output')) {
            reads.set(name, slotRead || reads.get(name) === true);
          }
        }
        return reads;
      })
      .filter((reads) => reads.size >= 2);
    const fresh = [...collidingRenderedNames(readsByGroup, parameterValues, inherited)].filter(
      (name) => !withdrawn.has(name)
    );
    if (fresh.length === 0) return;
    for (const name of fresh) {
      withdrawn.add(name);
      withdrawRenderedParameterSpelling(inherited, name);
    }
  }
}

function collidingRenderedNames(
  readsByGroup: ReadonlyArray<Map<string, boolean>>,
  parameterValues: Record<string, unknown>,
  inherited: RecordedSecretValues
): Set<string> {
  const withdraw = new Set<string>();
  for (const reads of readsByGroup) {
    const byPlaintext = new Map<string, Map<string, string[]>>();
    const slotReadPlaintexts = new Set<string>();
    for (const [name, slotRead] of reads) {
      if (!Object.hasOwn(parameterValues, name)) continue;
      const value = parameterValues[name];
      for (const [plaintext, survivor] of inheritedSecretsCarriedBy(value, inherited)) {
        const expression = carriedExpressionFor(inherited, name, value, plaintext, survivor);
        const rendered =
          typeof inheritedParameterExpression(inherited, name, plaintext) !== 'string' &&
          inheritedRenderedToken(inherited, name, value, plaintext) !== undefined;
        let byExpression = byPlaintext.get(plaintext);
        if (byExpression === undefined) {
          byExpression = new Map();
          byPlaintext.set(plaintext, byExpression);
        }
        let renderedNames = byExpression.get(expression);
        if (renderedNames === undefined) {
          renderedNames = [];
          byExpression.set(expression, renderedNames);
        }
        if (rendered) renderedNames.push(name);
        if (slotRead) slotReadPlaintexts.add(plaintext);
      }
    }
    for (const [plaintext, byExpression] of byPlaintext) {
      if (byExpression.size < 2 || !slotReadPlaintexts.has(plaintext)) continue;
      for (const renderedNames of byExpression.values()) {
        for (const name of renderedNames) withdraw.add(name);
      }
    }
  }
  return withdraw;
}

const POSITIONED_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Join', 'Fn::Sub']);

function parameterReadsOf(
  node: unknown,
  names: ReadonlySet<string>,
  reread: { bind: ParameterBinding; inherited: RecordedSecretValues } | undefined,
  positionsArrays: boolean
): Map<string, boolean> {
  const reads = new Map<string, boolean>();
  const add = (name: string, slotRead: boolean): void => {
    reads.set(name, slotRead || reads.get(name) === true);
  };
  const visit = (value: unknown, slotRead: boolean, atLeaf: boolean): void => {
    if (Array.isArray(value)) {
      const mayShrink = atLeaf
        ? !positionsArrays || !arrayPairsWhateverDrops(value)
        : value.some(
            (element) =>
              element !== null &&
              typeof element === 'object' &&
              !Array.isArray(element) &&
              (Object.hasOwn(element, 'Fn::If') ||
                (element as Record<string, unknown>)['Ref'] === 'AWS::NoValue')
          );
      for (const element of value) {
        visit(element, slotRead || mayShrink, atLeaf && !mayShrink);
      }
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const intrinsic = Object.keys(record).some((key) => key === 'Ref' || key.startsWith('Fn::'));
    if (
      intrinsic &&
      atLeaf &&
      reread !== undefined &&
      rereadParameterExpression(record, reread.bind, reread.inherited) !== undefined
    ) {
      for (const name of refNamesIn(record, names)) add(name, false);
      return;
    }
    const ref = record['Ref'];
    if (typeof ref === 'string' && names.has(ref)) add(ref, slotRead);
    const placeholderSlot =
      !positionsArrays &&
      unkeyedPlaceholderParts(record, (name) => certifiesPlaceholder(name, reread)) >
        MAX_UNKEYED_PARTS;
    const sub = record['Fn::Sub'];
    const text = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
    if (typeof text === 'string') {
      for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const name = match[1]!.trim();
        if (names.has(name)) add(name, slotRead || placeholderSlot);
      }
    }
    for (const [key, child] of Object.entries(record)) {
      visit(
        child,
        slotRead || placeholderSlot || (key.startsWith('Fn::') && !POSITIONED_INTRINSICS.has(key)),
        atLeaf && !intrinsic
      );
    }
  };
  visit(node, reread === undefined, true);
  return reads;
}

/** Must match how many unkeyed parts positionByParameterPlaceholders' template parse accepts. */
const MAX_UNKEYED_PARTS = 1;

function certifiesPlaceholder(
  name: string,
  reread: { bind: ParameterBinding; inherited: RecordedSecretValues } | undefined
): boolean {
  if (reread === undefined) return false;
  if (name.startsWith('AWS::')) return inheritedPseudoValue(reread.inherited, name) !== undefined;
  const bound = reread.bind(name);
  if (bound === undefined) return false;
  if (inheritedSecretsCarriedBy(bound.value, reread.inherited).length === 0) return false;
  return typeof inheritedParameterExpression(reread.inherited, name, bound.value) === 'string';
}

function unkeyedPlaceholderParts(
  record: Record<string, unknown>,
  certified: (name: string) => boolean
): number {
  const keyed = (value: unknown): boolean =>
    typeof value === 'string' ||
    (value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === 1 &&
      typeof (value as Record<string, unknown>)['Ref'] === 'string' &&
      certified((value as Record<string, unknown>)['Ref'] as string));
  if (Object.hasOwn(record, 'Fn::Join')) {
    const args = record['Fn::Join'];
    if (!Array.isArray(args) || args.length !== 2 || !Array.isArray(args[1])) {
      return Number.POSITIVE_INFINITY;
    }
    return (args[1] as unknown[]).filter((part) => !keyed(part)).length;
  }
  if (Object.hasOwn(record, 'Fn::Sub')) {
    const args = record['Fn::Sub'];
    const [template, variables] =
      typeof args === 'string' ? [args, {}] : Array.isArray(args) ? [args[0], args[1]] : [];
    if (typeof template !== 'string' || variables === null || typeof variables !== 'object') {
      return Number.POSITIVE_INFINITY;
    }
    let unkeyed = 0;
    for (const hit of template.matchAll(/\$\{(!)?([^}]*)\}/g)) {
      const name = hit[2] ?? '';
      if (hit[1] === '!' || name === '') continue;
      const bound = Object.hasOwn(variables, name)
        ? keyed((variables as Record<string, unknown>)[name])
        : certified(name);
      if (!bound) unkeyed += 1;
    }
    return unkeyed;
  }
  return 0;
}

interface ReadsGroupPart {
  readonly node: unknown;
  readonly mode: 'resource' | 'output' | 'slot';
}

function outputsGroupParts(outputs: unknown): ReadsGroupPart[] {
  if (outputs === null || typeof outputs !== 'object' || Array.isArray(outputs)) {
    return [{ node: outputs, mode: 'slot' }];
  }
  const parts: ReadsGroupPart[] = [];
  for (const output of Object.values(outputs as Record<string, unknown>)) {
    if (output === null || typeof output !== 'object' || Array.isArray(output)) {
      parts.push({ node: output, mode: 'slot' });
      continue;
    }
    const { Value: value, ...rest } = output as Record<string, unknown>;
    parts.push({ node: value, mode: 'output' }, { node: rest, mode: 'slot' });
  }
  return parts;
}

function refNamesIn(node: unknown, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const element of value) visit(element);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record['Ref'] === 'string' && names.has(record['Ref'])) found.add(record['Ref']);
    const sub = record['Fn::Sub'];
    const text = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
    if (typeof text === 'string') {
      for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const name = match[1]!.trim();
        if (names.has(name)) found.add(name);
      }
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(node);
  return found;
}

function recordInheritedNoEchoListElements(
  resolver: IntrinsicFunctionResolver,
  inherited: RecordedSecretValues,
  recorded: RecordedSecretValues,
  value: unknown,
  context: ResolverContext
): void {
  if (!Array.isArray(value)) return;
  const parameterValues = [...inherited.keys()].filter((plaintext) =>
    isNoEchoParameterPlaintext(inherited, plaintext)
  );
  if (parameterValues.length === 0) return;
  const joined = value.map((element) => String(element)).join(',');
  const normalized = (plaintext: string): string =>
    plaintext
      .split(',')
      .map((piece) => piece.trim())
      .join(',');
  if (!parameterValues.some((plaintext) => `,${normalized(plaintext)},`.includes(`,${joined},`))) {
    return;
  }
  for (const element of value) {
    if (typeof element !== 'string' || element.length < MIN_NEEDLE_LENGTH) continue;
    recordNoEchoParameterFreshValue(element, recorded, publicNoEchoTokens(resolver, context));
  }
}

export function recordNoEchoParameterValue(
  resolver: IntrinsicFunctionResolver,
  paramDef: ParameterDefinition | undefined,
  value: unknown,
  context: ResolverContext
): void {
  const bag = context.recordedSecretValues;
  if (!declaresNoEcho(paramDef) || bag === undefined) return;
  recordLogOnlyParameterValue(bag, value);
  recordNoEchoParameterFreshValue(value, bag, publicNoEchoTokens(resolver, context));
}

/** As `inheritedSecretsCarriedBy` matches: a sub-floor plaintext only as the whole value. */
function occurrences(text: string, plaintext: string): number {
  if (plaintext.length < MIN_NEEDLE_LENGTH) return text === plaintext ? 1 : 0;
  return text.split(plaintext).length - 1;
}

/**
 * The pair for a plaintext's trimmed text. Edge whitespace the expression also spells is literal
 * frame text and is cut from it; the rest is the secret's own, kept in the expression (re-resolving
 * it yields the padded value).
 */
function trimmedPairOf(plaintext: string, expression: string): [string, string] | undefined {
  const trimmed = boundParameterText(plaintext);
  if (trimmed === '') return undefined;
  const lead = plaintext.length - plaintext.replace(/^[\t\n\r ]+/, '').length;
  const trail = plaintext.length - plaintext.replace(/[\t\n\r ]+$/, '').length;
  let from = 0;
  while (from < lead && expression.charAt(from) === plaintext.charAt(from)) from++;
  let cut = 0;
  while (
    cut < trail &&
    cut < expression.length - from &&
    expression.charAt(expression.length - 1 - cut) === plaintext.charAt(plaintext.length - 1 - cut)
  ) {
    cut++;
  }
  const spelled = expression.slice(from, expression.length - cut);
  return spelled === trimmed ? undefined : [trimmed, spelled];
}

/**
 * Refuse, don't record pre-coercion: redacting number leaves by String(n) misses "007" and
 * over-matches common numbers. A trim's cut is recorded instead, as an extra inherited pair.
 */
export function refuseCoercedInheritedSecret(
  resolver: ResolverMasker & Pick<IntrinsicFunctionResolver, 'coerceParameterValue'>,
  name: string,
  paramDef: ParameterDefinition,
  userValue: string,
  inherited: RecordedSecretValues | undefined
): void {
  if (!inherited || inherited.size === 0) return;
  // Compare pairs before and after coercion, not by Type: comma-splitting shreds JSON secrets.
  // NoEcho params are masked by position instead.
  const secretPairs: RecordedSecretValues = new Map(
    [...inherited].filter(([plaintext]) => !isNoEchoParameterPlaintext(inherited, plaintext))
  );
  if (secretPairs.size === 0) return;
  const carried = inheritedSecretsCarriedBy(userValue, secretPairs);
  if (carried.length === 0) return;
  // Non-retryable: the message holds a template-controlled name that substring retry classifiers
  // can read as transient.
  const loggedName = displayMasked(resolver, name);
  const loggedType = displayMasked(resolver, paramDef.Type);
  // Per pair and per occurrence, over what the child binds: the value trim or a list member trim
  // can cut a padded frame or secret, which only a trimmed pair maps back to its expression; a
  // coercion to a number, or a split through the secret, leaves no text to map.
  const coerced = resolver.coerceParameterValue(userValue, paramDef.Type);
  const texts = (Array.isArray(coerced) ? coerced : [coerced]).filter(
    (leaf): leaf is string => typeof leaf === 'string'
  );
  const count = (needle: string): number =>
    texts.reduce((sum, text) => sum + occurrences(text, needle), 0);
  const pairs = new Map<string, string>();
  let lost = false;
  for (const [plaintext, expression] of carried) {
    const given = occurrences(userValue, plaintext);
    if (count(plaintext) >= given) continue;
    const pair = trimmedPairOf(plaintext, expression);
    const held = pair === undefined ? undefined : (pairs.get(pair[0]) ?? inherited.get(pair[0]));
    // A trimmed text below the needle floor is matched only whole, and the parent set up no
    // sub-floor handling for a plaintext above it.
    if (
      pair === undefined ||
      (pair[0].length < MIN_NEEDLE_LENGTH && plaintext.length >= MIN_NEEDLE_LENGTH) ||
      count(pair[0]) < given ||
      (held !== undefined && held !== pair[1])
    ) {
      lost = true;
      break;
    }
    pairs.set(pair[0], pair[1]);
  }
  if (!lost) {
    for (const [plaintext, expression] of pairs) inherited.set(plaintext, expression);
    return;
  }
  if (typeof coerced === 'string') {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Nested-stack parameter ${quotedRender(loggedName, "'")} is passed a value holding a ` +
          `SECRET dynamic reference, and the value or the secret itself begins or ends with ` +
          `whitespace. A parameter value binds with surrounding spaces, tabs and newlines ` +
          `trimmed, as in CloudFormation, and cdkd cannot map the trimmed text back to one ` +
          `{{resolve:...}} expression, so the DECRYPTED secret would be left in the child ` +
          `stack's state.json. Remove the whitespace from the parent's Parameters value or ` +
          `from the secret, or read the secret in the nested stack with its own ` +
          `{{resolve:...}} reference.`,
        undefined,
        'NESTED_STACK_SECRET_PARAMETER_TYPE'
      )
    );
  }
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Nested-stack parameter ${quotedRender(loggedName, "'")} is declared ${QUOTABLE_RENDER.test(loggedType) ? `'Type: ${loggedType}'` : 'with a Type that is not a plain identifier'}, but the ` +
        `parent stack resolved a SECRET dynamic reference into it. cdkd keeps a resolved ` +
        `secret out of persisted state by rewriting STRING leaves back to their ` +
        `{{resolve:...}} expression; coercing this value to ${quotedRender(loggedType, "'", 'that Type')} destroys the ` +
        `plaintext cdkd would have matched on, so the DECRYPTED secret would be left in the ` +
        `child stack's state.json with nothing to redact it back ` +
        `to. Declare ${quotedRender(loggedName, "'", 'the parameter')} as 'Type: String' in the nested stack's template (CDK does ` +
        `this by default for cross-stack references), or stop passing a secret reference ` +
        `into it.`,
      undefined,
      'NESTED_STACK_SECRET_PARAMETER_TYPE'
    )
  );
}
