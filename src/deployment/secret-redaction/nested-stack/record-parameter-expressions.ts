import { isMaskLeaf } from '../recorded-secrecy.js';
import {
  SECRET_MASK,
  resolvedPlaintextOf,
  substitutedSpellingOf,
  type RecordedSecretValues,
} from '../pairs.js';
import { crossStackSourceKey, storeAssociation } from '../cross-stack.js';
import { dynamicReferenceTokens } from '../redact-path/reference-tokens.js';
import { hasSecretStamps, referencesConsumedBy } from '../consumed-references.js';
import { derivesTransformedSecret } from '../derived-secret-leaves.js';
import { attributionRefusedReadsOf } from './refused-parameter-reads.js';
import {
  isPlainObject,
  isSingleDynamicReferenceToken,
  MIN_NEEDLE_LENGTH,
  TEMPLATE_DERIVED_RULES,
} from '../rules.js';
import { redactForState, redactAtProvenance } from '../context.js';
import { plaintextIndexOf } from '../certified-positions.js';
import {
  intrinsicSkeletonSegments,
  UNKNOWN_PART,
  UNKNOWN_PART_PLACEHOLDER,
  singleSpanFrame,
  rendersLiteralTo,
} from '../positions.js';
import { dynamicReferenceSpans, withoutLiteralRendering } from '../redact-path.js';
import {
  TAINTED_WITHOUT_SPAN,
  positionBySubstitutionSpans,
} from '../redact-path/substitution-spans.js';
import { SPELLED_SECRET_REFERENCE_PREFIXES } from '../anchors.js';
import { recordDerivedMaskOnlyValue, wholeStringLeavesOf } from '../mask-only.js';
import {
  NESTED_STACK_RESOURCE_TYPE,
  UNFRAMED_SPELLING,
  carriesSubFloorEvidence,
  cutSecretParameters,
  markAttributionRefusedParameter,
  markCutSecretParameter,
  nestedStackParameterExpressions,
  renderedParameterSpellings,
} from './parameter-tables.js';
import { inheritedRenderedSpan } from './inherited-parameters.js';
import { recordNestedStackRowTagSpellings } from './row-tag-spellings.js';
import { holdsSecretCut } from '../holds-split.js';

/**
 * Expressions come from positioning the parent's source: the plaintext-keyed map collapses
 * parameters that share a value.
 */
export function recordNestedStackParameterExpressions(
  secrets: RecordedSecretValues,
  resourceType: string,
  resolvedProperties: unknown,
  sourceProperties: unknown,
  provenance: 'template-derived' | 'state-derived' = 'template-derived'
): void {
  if (resourceType !== NESTED_STACK_RESOURCE_TYPE) return;
  // Template sources only: a state record can hold a `NoEcho` plaintext, which would be certified
  // as template text.
  if (provenance === 'template-derived') {
    recordNestedStackRowTagSpellings(secrets, resourceType, resolvedProperties, sourceProperties);
  }
  if (!isPlainObject(resolvedProperties) || !isPlainObject(sourceProperties)) return;
  if (!Object.hasOwn(resolvedProperties, 'Parameters')) return;
  if (!Object.hasOwn(sourceProperties, 'Parameters')) return;
  const resolvedParameters = resolvedProperties['Parameters'];
  const sourceParameters = sourceProperties['Parameters'];
  if (!isPlainObject(resolvedParameters) || !isPlainObject(sourceParameters)) return;
  // Before the gate: a short secret records only log-only values, and a list is still handed on.
  for (const [name, sourceLeaf] of Object.entries(sourceParameters)) {
    if (
      typeof sourceLeaf === 'object' &&
      sourceLeaf !== null &&
      feedsCutSecret(sourceLeaf, secrets)
    ) {
      markCutSecretParameter(secrets, name);
    }
  }
  if (secrets.size === 0 && !carriesSubFloorEvidence(secrets) && !hasSecretStamps(secrets)) return;

  const positioned = withoutLiteralRendering(() =>
    redactAtProvenance({ ...resolvedParameters }, secrets, sourceParameters, provenance, true)
  ) as Record<string, unknown>;

  let table = nestedStackParameterExpressions.get(secrets);
  for (const [name, resolvedValue] of Object.entries(resolvedParameters)) {
    const sourceLeaf = sourceParameters[name];
    if (typeof resolvedValue !== 'string') continue;
    const spelling =
      typeof sourceLeaf === 'string'
        ? !isSingleDynamicReferenceToken(sourceLeaf) && positioned[name] === sourceLeaf
          ? sourceLeaf
          : undefined
        : provenance === 'template-derived'
          ? substitutionSpelling(resolvedValue, sourceLeaf, secrets, name)
          : undefined;
    // A transformed secret has no reference to pass down: the child masks it by value.
    if (isMaskLeaf(positioned[name]) && derivesTransformedSecret(sourceLeaf, secrets)) {
      recordDerivedMaskOnlyValue(secrets, resolvedValue);
      // Too short to be found by value: the child masks what reads the parameter.
      if (resolvedValue.length < MIN_NEEDLE_LENGTH) {
        markAttributionRefusedParameter(secrets, name, 'masked');
      }
    }
    // Containment on purpose (fail closed): a public value equal to a secret's text cannot be told
    // from one carrying it.
    if (
      holdsSubFloorSecret(resolvedValue, secrets) ||
      holdsConsumedSubFloorSecret(resolvedValue, sourceLeaf, secrets) ||
      (isPlainObject(sourceLeaf) && attributionRefusedReadsOf(sourceLeaf, secrets) !== undefined)
    ) {
      markAttributionRefusedParameter(secrets, name, 'sub-floor');
    }
    const passedOn =
      spelling === undefined && isPlainObject(sourceLeaf)
        ? handedOnSpelling(resolvedValue, sourceLeaf, secrets)
        : undefined;
    const written = passedOn ?? spelling;
    if (written === undefined) continue;
    if (passedOn === undefined && !rendersLiteralTo(written, secrets, resolvedValue)) continue;
    let rendered = renderedParameterSpellings.get(secrets);
    if (rendered === undefined) {
      rendered = new Map();
      renderedParameterSpellings.set(secrets, rendered);
    }
    const previous = rendered.get(name);
    if (previous === undefined) {
      rendered.set(name, {
        spelling: written,
        value: resolvedValue,
        ...(passedOn !== undefined && { handedOn: true as const }),
      });
    } else if (previous?.spelling !== written || previous.value !== resolvedValue) {
      rendered.set(name, null);
    }
  }
  for (const [name, resolvedValue] of Object.entries(resolvedParameters)) {
    // String-only is deliberate: the child always receives a string, since `extractParameters`
    // joins arrays.
    if (typeof resolvedValue !== 'string' || !secrets.has(resolvedValue)) continue;
    const expression = positioned[name];
    if (typeof expression !== 'string') continue;
    if (!isSingleDynamicReferenceToken(expression)) continue;
    // On refusal the position pass returns the map's survivor for another parameter, so a
    // literal-source mismatch must not be recorded.
    const sourceLeaf = sourceParameters[name];
    if (typeof sourceLeaf === 'string' && expression !== sourceLeaf) continue;
    // A self-referential secret (value equals its own token) reaches here; recording it would
    // persist the secret.
    if (expression === resolvedValue) continue;
    // Refuse at write time: the diff and persist readers hold different bags and could otherwise
    // disagree.
    const seenResolvingTo = plaintextIndexOf(secrets).get(expression);
    if (seenResolvingTo !== undefined && seenResolvingTo !== resolvedValue) continue;
    // String sources only: inherited child-bag entries carry no pairs. Keep the `plaintextIndexOf`
    // check too: a paired token may match another inherited plaintext.
    if (
      typeof sourceLeaf === 'string' &&
      resolvedPlaintextOf(secrets, expression) !== resolvedValue
    ) {
      continue;
    }
    if (table === undefined) {
      table = new Map();
      nestedStackParameterExpressions.set(secrets, table);
    }
    storeAssociation(table, name, expression, resolvedValue);
  }

  const framesByValue = new Map<string, Set<string | typeof UNFRAMED_SPELLING>>();
  const tokensOf = new Map<string, Set<string>>();
  // Trust an object source's written spelling only if the source spells `secretsmanager:` /
  // `ssm-secure:`; a public `ssm` leaf can match a secret sibling's token.
  const frameSpellings = new Map<string, string | undefined>();
  const frameSpellingOf = (name: string): string | undefined => {
    if (!frameSpellings.has(name)) frameSpellings.set(name, computeFrameSpelling(name));
    return frameSpellings.get(name);
  };
  const computeFrameSpelling = (name: string): string | undefined => {
    const resolvedValue = resolvedParameters[name];
    if (typeof resolvedValue !== 'string') return undefined;
    const sourceLeaf = sourceParameters[name];
    if (typeof sourceLeaf === 'string') return sourceLeaf;
    if (!isPlainObject(sourceLeaf)) return undefined;
    const written = positioned[name];
    if (typeof written !== 'string') return undefined;
    const segments = intrinsicSkeletonSegments(sourceLeaf, secrets);
    const rendered = segments
      ?.map((s) => (s === UNKNOWN_PART ? UNKNOWN_PART_PLACEHOLDER : s))
      .join('');
    const spans = rendered === undefined ? [] : dynamicReferenceSpans(rendered);
    if (rendered !== undefined && spans.length === 1) {
      const [span] = spans as [{ start: number; end: number }];
      const ownToken = rendered.slice(span.start, span.end);
      if (
        written !== resolvedValue &&
        SPELLED_SECRET_REFERENCE_PREFIXES.some((prefix) => ownToken.startsWith(prefix))
      ) {
        return written;
      }
    }
    const substituted = substitutedSpellingOf(secrets, sourceLeaf, resolvedValue);
    if (substituted === undefined) return undefined;
    return written === resolvedValue || written === substituted ? substituted : undefined;
  };
  const certifiedSpellingOf = (name: string): string | undefined => {
    const sourceLeaf = sourceParameters[name];
    if (typeof sourceLeaf === 'string') {
      return positioned[name] === sourceLeaf ? sourceLeaf : undefined;
    }
    return frameSpellingOf(name);
  };
  const unwrittenValues = new Set<string>();
  for (const [name, resolvedValue] of Object.entries(resolvedParameters)) {
    if (typeof resolvedValue !== 'string') continue;
    const spelling = frameSpellingOf(name);
    const frame = spelling === undefined ? undefined : singleSpanFrame(resolvedValue, spelling);
    const frames = framesByValue.get(resolvedValue) ?? new Set<string | typeof UNFRAMED_SPELLING>();
    const unframed =
      frame === undefined || resolvedPlaintextOf(secrets, frame.token) !== frame.middle;
    frames.add(
      unframed ? UNFRAMED_SPELLING : `${frame.prefix.length}:${frame.prefix}${frame.suffix}`
    );
    framesByValue.set(resolvedValue, frames);
    if (!unframed) {
      const tokens = tokensOf.get(resolvedValue) ?? new Set<string>();
      tokens.add(frame.token);
      tokensOf.set(resolvedValue, tokens);
      if (typeof sourceParameters[name] !== 'string' && positioned[name] !== spelling) {
        unwrittenValues.add(resolvedValue);
      }
    }
  }
  for (const value of unwrittenValues) {
    if (tokensOf.get(value)?.size !== 1) framesByValue.get(value)?.add(UNFRAMED_SPELLING);
  }
  const rowWithoutParameters: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(resolvedProperties)) {
    if (key !== 'Parameters') rowWithoutParameters[key] = value;
  }
  const outsideLeaves = wholeStringLeavesOf(rowWithoutParameters);
  const framed = new Map<string, string>();
  const framedByName: Array<[name: string, expression: string, plaintext: string]> = [];
  for (const [name, resolvedValue] of Object.entries(resolvedParameters)) {
    if (typeof resolvedValue !== 'string') continue;
    const spelling = certifiedSpellingOf(name);
    if (spelling === undefined) continue;
    if (redactForState(resolvedValue, { provenance: 'value-scan', secrets }) !== resolvedValue)
      continue;
    // Require the pair under both rulesets: whole-token sources reach here with no evidence that
    // the token resolved to this value.
    const frame = singleSpanFrame(resolvedValue, spelling);
    if (frame === undefined || resolvedPlaintextOf(secrets, frame.token) !== frame.middle) continue;
    if (framesByValue.get(resolvedValue)?.size !== 1) continue;
    const isNeedle = resolvedValue.length >= MIN_NEEDLE_LENGTH;
    const rewrites = (leaf: string): boolean =>
      leaf === resolvedValue || (isNeedle && leaf.includes(resolvedValue));
    let embedded = false;
    for (const leaf of outsideLeaves) {
      if (rewrites(leaf)) {
        embedded = true;
        break;
      }
    }
    for (const other of Object.values(resolvedParameters)) {
      if (embedded) break;
      if (typeof other === 'string') {
        if (other !== resolvedValue && rewrites(other)) embedded = true;
        continue;
      }
      for (const leaf of wholeStringLeavesOf(other)) {
        if (rewrites(leaf)) {
          embedded = true;
          break;
        }
      }
    }
    if (embedded) continue;
    framedByName.push([name, spelling, resolvedValue]);
    // If the token is not the map's survivor, a same-frame sibling around a different token would
    // wrongly take this entry, so every spelling must carry this token.
    if (secrets.get(frame.middle) !== frame.token && tokensOf.get(resolvedValue)?.size !== 1) {
      continue;
    }
    framed.set(resolvedValue, spelling);
  }
  for (const [plaintext, expression] of framed) secrets.set(plaintext, expression);
  for (const [name, expression, plaintext] of framedByName) {
    if (table === undefined) {
      table = new Map();
      nestedStackParameterExpressions.set(secrets, table);
    }
    storeAssociation(table, name, expression, plaintext);
  }
}

/** The spelling this stack was itself given for a parameter it passes on as it is. */
function handedOnSpelling(
  value: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): string | undefined {
  const key = Object.hasOwn(source, 'Ref') ? crossStackSourceKey(source) : undefined;
  return key === undefined ? undefined : inheritedRenderedSpan(secrets, key, value)?.spelling;
}

function substitutionSpelling(
  resolvedValue: string,
  sourceLeaf: unknown,
  secrets: RecordedSecretValues,
  name: string
): string | undefined {
  const placed = positionBySubstitutionSpans(
    resolvedValue,
    sourceLeaf,
    secrets,
    TEMPLATE_DERIVED_RULES,
    (text) => redactForState(text, { provenance: 'value-scan', secrets })
  );
  const spelled = placed === TAINTED_WITHOUT_SPAN ? SECRET_MASK : placed;
  if (isMaskLeaf(spelled)) {
    recordDerivedMaskOnlyValue(secrets, resolvedValue);
    markAttributionRefusedParameter(secrets, name, 'masked');
  }
  return spelled === undefined || isMaskLeaf(spelled) || spelled === resolvedValue
    ? undefined
    : spelled;
}

/** Cut from a secret by `Fn::Split`, or reading a parameter that was. */
function feedsCutSecret(sourceLeaf: object, secrets: RecordedSecretValues): boolean {
  if (holdsSecretCut(sourceLeaf)) return true;
  const cut = cutSecretParameters.get(secrets);
  if (cut === undefined || cut.size === 0) return false;
  const reads = (node: unknown, depth: number): boolean => {
    if (depth > 64) return true;
    if (Array.isArray(node)) return node.some((item) => reads(item, depth + 1));
    if (!isPlainObject(node)) return false;
    return Object.entries(node).some(([key, inner]) => {
      if (key === 'Ref' && typeof inner === 'string' && cut.has(inner)) return true;
      if (key === 'Fn::Sub') {
        const text =
          typeof inner === 'string' ? inner : Array.isArray(inner) ? inner[0] : undefined;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
            if (cut.has(match[1]!.split('.')[0]!)) return true;
          }
        }
      }
      return reads(inner, depth + 1);
    });
  };
  return reads(sourceLeaf, 0);
}

function holdsConsumedSubFloorSecret(
  value: string,
  sourceLeaf: unknown,
  secrets: RecordedSecretValues
): boolean {
  const tokens =
    typeof sourceLeaf === 'string'
      ? dynamicReferenceTokens(sourceLeaf)
      : isPlainObject(sourceLeaf)
        ? [...referencesConsumedBy(secrets, sourceLeaf)]
        : [];
  for (const token of tokens) {
    const plaintext = resolvedPlaintextOf(secrets, token);
    if (plaintext === undefined || plaintext === '' || plaintext.length >= MIN_NEEDLE_LENGTH)
      continue;
    if (value.includes(plaintext)) return true;
  }
  return false;
}

function holdsSubFloorSecret(value: string, secrets: RecordedSecretValues): boolean {
  for (const [plaintext, expression] of secrets) {
    if (plaintext === '' || plaintext.length >= MIN_NEEDLE_LENGTH) continue;
    if (!isMaskLeaf(expression) && value.includes(plaintext)) return true;
  }
  return false;
}
