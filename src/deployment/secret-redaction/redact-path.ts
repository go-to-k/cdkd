import { persistedHeldList } from './held-lists.js';
import { referencesConsumedBy } from './consumed-references.js';
import { derivesTransformedSecret, holdsDerivedSecret } from './derived-secret-leaves.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { maskSecretMembers } from './unpaired-list-members.js';
import { mentionsDynamicReference, valueMentionsDynamicReference } from './recorded-secrecy.js';
import { maskWholeValue } from './noecho-leaves.js';
import { SECRET_MASK, resolvedPlaintextOf, type RecordedSecretValues } from './pairs.js';
import {
  type PathSourceRules,
  isDynamicReferenceString,
  isSingleDynamicReferenceToken,
  isPlainObject,
} from './rules.js';
import { spanNamesResolvableService } from './anchors.js';
import { redactForState } from './context.js';
import {
  positionByEmbeddedSpan,
  positionByIntrinsicSkeleton,
  positionByIntrinsicFrame,
} from './positions.js';
import { positionByCrossStackSource } from './certified-positions.js';
import { positionByParameterPlaceholders } from './placeholder-positions.js';
import { positionListByCrossStackSource, identityKeyFor } from './identity-keys.js';
import {
  positionByInheritedParameter,
  positionByParameterReread,
  keepsInheritedSubFloorText,
  scannedSubFloorRead,
} from './nested-stack.js';
import { isKnownSecretExpression } from './mask-only.js';
import { sourceElementsKeptFor, keptLiteralsCorroborate } from './redact-path/array-drop.js';
import {
  RENDERED_DEFINITION_KEYS,
  definitionSourceCarriesSecret,
  nameDefinitionSecrets,
} from './redact-path/definition.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import {
  isSourcePlainLiteral,
  rerenderedSourceLiteral,
  templateLiteralElementKeeper,
} from './redact-path/template-literal.js';
import { positionByLiteralRendering } from './redact-path/literal-rendering.js';
import {
  TAINTED_WITHOUT_SPAN,
  positionBySubstitutionSpans,
} from './redact-path/substitution-spans.js';
import { attributionRefusedReadsOf } from './nested-stack/refused-parameter-reads.js';
import { placeUnpairedListElements } from './redact-path/unplaced-list-elements.js';

export { sourceElementsKeptFor, arrayPairsWhateverDrops } from './redact-path/array-drop.js';
export {
  isReadbackProjectedFromState,
  subtreeHasDynamicReference,
  pathCrossesDottedKey,
} from './redact-path/subtree.js';
export {
  RENDERED_DEFINITION_KEYS,
  definitionSourceCarriesSecret,
  type SentinelDefinition,
  type SecretLeaf,
  sentinelDefinitionOf,
  alignedSecretLeaf,
  collectObjectKeys,
  spelledKeysOf,
  someKeyIsUnspelled,
  replaceAtPath,
} from './redact-path/definition.js';
export { isUncertifiedBaselineMaskPosition } from './redact-path/baseline-mask.js';
export { secretRerenderPairs, keepTemplateLiteralLeaves } from './redact-path/template-literal.js';
export { staticTemplateText, withoutLiteralRendering } from './redact-path/literal-rendering.js';
export {
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  dynamicReferenceTokens,
  dynamicReferenceSpans,
  mixedLeafMayCarryPublicReference,
} from './redact-path/reference-tokens.js';
export {
  hasPlainPrototype,
  isOrdinaryDate,
  deepEqualJsonValue,
} from './redact-path/json-equality.js';

/**
 * Position, not value, tells apart expressions sharing one plaintext; the value scan is the
 * fallback where no position is known.
 */
export function redactByPath(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  rules: PathSourceRules,
  secretExpressions: ReadonlySet<string>,
  bagIsSameGeneration: boolean
): unknown {
  // A snapshot masked there knew of no reference that stands for what AWS holds.
  if (bag === SECRET_MASK && rules.sourceIsTemplate !== true) return bag;
  if (isDynamicReferenceString(source) && typeof bag === 'string') {
    // A TEMPLATE source can hold public ssm references, which must stay RESOLVED in state or every
    // diff differs.
    if (
      isSingleDynamicReferenceToken(source) &&
      (rules.trustAnyExpression || isKnownSecretExpression(source, secretExpressions))
    ) {
      // Unless the source is the same generation, never overwrite a bag token; one of a resolvable
      // service gets whole-value redaction only, as a scan can splice into it.
      if (!rules.sourceIsSameGeneration && isSingleDynamicReferenceToken(bag)) {
        if (!spanNamesResolvableService(bag))
          return redactForState(bag, { provenance: 'value-scan', secrets });
        return secrets.get(bag) ?? bag;
      }
      if (rules.bagIsPreviousGeneration)
        return redactForState(bag, { provenance: 'value-scan', secrets });
      return source;
    }
    return positionByEmbeddedSpan(bag, source, secrets, bagIsSameGeneration);
  }
  if (isSourcePlainLiteral(bag, source, rules)) return bag;
  const rerendered = rerenderedSourceLiteral(bag, source, secrets, rules);
  if (rerendered !== undefined) return rerendered;
  if (isPlainObject(source) && derivesTransformedSecret(source, secrets)) {
    // A derived list persists as ONE mask: a list of masks would reveal the piece count.
    return Array.isArray(bag) ? SECRET_MASK : maskWholeValue(bag);
  }
  if ((typeof bag === 'string' || Array.isArray(bag)) && isPlainObject(source)) {
    // Must precede the arms below: they scan the CHILD bag, whose slot holds whichever parameter's
    // expression resolved last.
    const refused = attributionRefusedReadsOf(source, secrets);
    if (refused === 'masked') return SECRET_MASK;
    const inherited = positionByInheritedParameter(bag, source, secrets);
    if (inherited !== undefined) return inherited;
    const reread = positionByParameterReread(bag, source, secrets);
    if (reread !== undefined) return reread;
  }
  if (typeof bag === 'string' && isPlainObject(source)) {
    const valueScan = (text: string): unknown =>
      redactForState(text, { provenance: 'value-scan', secrets });
    // Fail closed: an arm that cannot finish masks the leaf.
    let substituted: ReturnType<typeof positionBySubstitutionSpans>;
    try {
      substituted = positionBySubstitutionSpans(bag, source, secrets, rules, valueScan);
    } catch {
      return SECRET_MASK;
    }
    // Consumed secret text with no span: only provenance or structural arms may place it;
    // otherwise mask, never value-scan.
    const tainted = substituted === TAINTED_WITHOUT_SPAN;
    // Arm answers are checked for ancestors' sub-floor secret text, which the child bag's own gap
    // checks cannot see.
    const subFloorRead = attributionRefusedReadsOf(source, secrets) !== undefined;
    const checked = (answer: string): string =>
      subFloorRead && keepsInheritedSubFloorText(answer, secrets) ? SECRET_MASK : answer;
    if (substituted !== TAINTED_WITHOUT_SPAN && substituted !== undefined) {
      return checked(substituted);
    }
    try {
      const answered = positionByCertifiedArms(
        bag,
        source,
        secrets,
        secretExpressions,
        bagIsSameGeneration,
        tainted
          ? undefined
          : () => positionByLiteralRendering(bag, source, secrets, rules, valueScan)
      );
      if (answered !== undefined) return checked(answered);
    } catch (error) {
      if (tainted) return SECRET_MASK;
      throw error;
    }
    if (tainted) return SECRET_MASK;
    if (subFloorRead) return scannedSubFloorRead(bag, source, secrets);
  }
  if (Array.isArray(bag) && rules.sourceIsTemplate === true) {
    const held = persistedHeldList(bag, source, secrets);
    if (held !== undefined) return held;
  }
  // A list holding consumed secret text is placed by cross-stack provenance or masked whole, never
  // by the list arms' search.
  if (
    Array.isArray(bag) &&
    isPlainObject(source) &&
    listHoldsConsumedSecret(bag, source, secrets)
  ) {
    try {
      return positionListByCrossStackSource(bag, source, secrets) ?? SECRET_MASK;
    } catch {
      return SECRET_MASK;
    }
  }
  if (Array.isArray(bag) && isPlainObject(source) && attributionRefusedReadsOf(source, secrets)) {
    const positionedList = positionListByCrossStackSource(bag, source, secrets);
    return positionedList !== undefined ? positionedList : SECRET_MASK;
  }
  if (Array.isArray(bag) && isPlainObject(source)) {
    // A `CommaDelimitedList` nested-stack parameter is coerced to an array, so a `{Ref}` source
    // can sit beside an array bag.
    const positionedList = positionListByCrossStackSource(bag, source, secrets);
    if (positionedList !== undefined) return positionedList;
  }
  if (Array.isArray(bag) && Array.isArray(source)) {
    // Keyed pairing must run before positional: a provider may reorder an equal-length list, and
    // unchanged resources have no plaintext to value-scan.
    const keep = templateLiteralElementKeeper(source, rules, secrets);
    const derivedElement = source.some((element) => holdsDerivedSecret(element, secrets));
    const key = identityKeyFor(bag, source, rules.listKeys);
    if (key !== undefined) {
      const sourceIndexById = new Map<string, number>();
      source.forEach((item, i) => {
        sourceIndexById.set((item as Record<string, unknown>)[key] as string, i);
      });
      // Casts rely on identityKeyFor having verified a unique, non-empty own string at `key` on
      // every element of both sides.
      let orderPreserved = true;
      const partnerIndex = bag.map((item, i) => {
        const j = sourceIndexById.get((item as Record<string, unknown>)[key] as string);
        if (j === undefined) return -1;
        if (j !== i) orderPreserved = false;
        return j;
      });

      // Keying must never pre-empt a positional descent that would be exact, or unpaired elements
      // can take a sibling's expression.
      const positionalIsExact =
        rules.descendArrays && bag.length === source.length && orderPreserved;
      const unpaired = placeUnpairedListElements(source, secrets, rules, listValueScan(secrets));
      return bag.map((item, i) => {
        const j = partnerIndex[i]!;
        if (j >= 0)
          return redactByPath(
            item,
            source[j],
            secrets,
            rules,
            secretExpressions,
            bagIsSameGeneration
          );
        if (positionalIsExact) {
          return redactByPath(
            item,
            source[i],
            secrets,
            rules,
            secretExpressions,
            bagIsSameGeneration
          );
        }
        if (derivedElement) return maskWholeValue(item);
        return unpaired !== undefined
          ? unpaired(item)
          : redactForState(item, { provenance: 'value-scan', secrets });
      });
    }
    if (rules.descendArrays && bag.length === source.length) {
      return bag.map((item, i) =>
        redactByPath(item, source[i], secrets, rules, secretExpressions, bagIsSameGeneration)
      );
    }
    if (rules.descendArrays && bag.length < source.length) {
      const kept = sourceElementsKeptFor(source, bag.length, secrets);
      if (kept !== undefined && keptLiteralsCorroborate(kept, bag, secrets)) {
        return bag.map((item, i) =>
          redactByPath(item, kept[i], secrets, rules, secretExpressions, bagIsSameGeneration)
        );
      }
    }
    const unpaired = placeUnpairedListElements(source, secrets, rules, listValueScan(secrets));
    if (derivedElement) {
      const only = bag.length === 1 && source.length === 1;
      const place = unpaired ?? listValueScan(secrets);
      const placed = bag.map((item) =>
        only
          ? redactByPath(item, source[0], secrets, rules, secretExpressions, bagIsSameGeneration)
          : place(item)
      );
      const masked = maskSecretMembers<unknown>(placed, source, {
        nodeOf: (node) => node,
        childOf: (node, key) => (node as Record<string | number, unknown>)[key],
        // A reference the walk above put back survives this mask.
        isSecret: (node) =>
          derivesTransformedSecret(node, secrets) || mentionsReferenceItself(node),
        holdsSecret: (node) =>
          holdsDerivedSecret(node, secrets) || valueMentionsDynamicReference(node),
        isOpaque: (node) => isPlainObject(node) && dispatchedIntrinsicKeyOf(node) !== undefined,
      });
      // The template spells such an element whole.
      return masked.map((item, i) => (isPlainObject(bag[i]) && keep?.(bag[i]) ? bag[i] : item));
    }
    if (keep !== undefined) {
      const rest = unpaired ?? listValueScan(secrets);
      return bag.map((item) => (keep(item) ? item : rest(item)));
    }
    if (unpaired !== undefined) return bag.map(unpaired);
  }
  // `hasPlainPrototype`: without it a `Date` in an AWS readback is rebuilt as `{}`, which `drift
  // --revert` can push.
  if (isPlainObject(bag) && hasPlainPrototype(bag) && isPlainObject(source)) {
    // Null prototype: an own `__proto__` key from `JSON.parse` would otherwise be silently
    // dropped.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(bag)) {
      // `Object.hasOwn`, not `in`: the prototype chain would answer for `constructor` or
      // `toString`.
      out[k] = Object.hasOwn(source, k)
        ? redactByPath(v, source[k], secrets, rules, secretExpressions, bagIsSameGeneration)
        : redactForState(v, { provenance: 'value-scan', secrets });
      // Neither the path pass nor the value scan reads object keys or numbers, so a rendered
      // definition needs its own pass.
      if (
        secrets.size > 0 &&
        RENDERED_DEFINITION_KEYS.has(k) &&
        definitionSourceCarriesSecret(source)
      ) {
        out[k] = nameDefinitionSecrets(out[k], source, secrets);
      }
    }
    return out;
  }
  return redactForState(bag, { provenance: 'value-scan', secrets });
}

function positionByCertifiedArms(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues,
  secretExpressions: Parameters<typeof positionByIntrinsicSkeleton>[3],
  bagIsSameGeneration: Parameters<typeof positionByIntrinsicFrame>[4],
  render: (() => string | undefined) | undefined
): string | undefined {
  const rendered = render?.();
  if (rendered !== undefined) return rendered;
  const certified = positionByCrossStackSource(bag, source, secrets);
  if (certified !== undefined) return certified;
  const placeheld = positionByParameterPlaceholders(bag, source, secrets);
  if (placeheld !== undefined) return placeheld;
  const positioned = positionByIntrinsicSkeleton(bag, source, secrets, secretExpressions);
  if (positioned !== undefined) return positioned;
  const framed = positionByIntrinsicFrame(
    bag,
    source,
    secrets,
    secretExpressions,
    bagIsSameGeneration
  );
  return framed;
}

function listHoldsConsumedSecret(
  bag: unknown[],
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): boolean {
  const plaintexts: string[] = [];
  for (const token of referencesConsumedBy(secrets, source)) {
    const plaintext = resolvedPlaintextOf(secrets, token);
    if (plaintext !== undefined && plaintext !== '') plaintexts.push(plaintext);
  }
  if (plaintexts.length === 0) return false;
  const holds = (value: unknown): boolean =>
    typeof value === 'string'
      ? plaintexts.some((plaintext) => value.includes(plaintext))
      : Array.isArray(value)
        ? value.some(holds)
        : value !== null && typeof value === 'object' && Object.values(value).some(holds);
  return holds(bag);
}

function listValueScan(secrets: RecordedSecretValues): (value: unknown) => unknown {
  return (value) => redactForState(value, { provenance: 'value-scan', secrets });
}

function mentionsReferenceItself(node: unknown): boolean {
  if (typeof node === 'string') return mentionsDynamicReference(node);
  return (
    isPlainObject(node) &&
    dispatchedIntrinsicKeyOf(node) !== undefined &&
    valueMentionsDynamicReference(node)
  );
}
