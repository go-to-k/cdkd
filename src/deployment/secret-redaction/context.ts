import {
  type PathSourceRules,
  TEMPLATE_DERIVED_RULES,
  TEMPLATE_PREVIOUS_GENERATION_RULES,
  TEMPLATE_SOURCED_RULES,
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_BASELINE_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  STATE_DERIVED_RULES,
} from './rules.js';
import { type RecordedSecretValues } from './pairs.js';
import { redactSecretsForState } from './redact-state.js';
import { withMirrorsRedacted } from '../../provisioning/mirrored-values.js';
import { listKeysOf } from './identity-keys.js';
import { isRecordingScope } from './recording.js';
import { keepRecordedLiteralLeaves } from './recorded-literals.js';

/** `resourceType` names the lists whose items only that type tells apart. */
export type RedactionContext =
  | { readonly provenance: 'value-scan'; readonly secrets: RecordedSecretValues }
  | {
      readonly provenance: 'template-derived' | 'template-previous-generation' | 'template-sourced';
      readonly secrets: RecordedSecretValues;
      readonly source: object;
      readonly resourceType?: string | undefined;
      readonly generation: 'same-generation' | 'unproven';
    }
  | {
      readonly provenance: 'state-derived';
      readonly secrets: RecordedSecretValues;
      readonly source: object;
      readonly resourceType: string | undefined;
      readonly generation: 'same-generation' | 'unproven';
    }
  | {
      readonly provenance: 'state-readback' | 'state-baseline' | 'state-cross-generation';
      readonly secrets: RecordedSecretValues;
      readonly source: object;
      readonly resourceType: string | undefined;
    };

export type RedactionProvenance = RedactionContext['provenance'];

const RULES_BY_PROVENANCE: Readonly<
  Record<Exclude<RedactionProvenance, 'value-scan'>, PathSourceRules>
> = {
  'template-derived': TEMPLATE_DERIVED_RULES,
  'template-previous-generation': TEMPLATE_PREVIOUS_GENERATION_RULES,
  'template-sourced': TEMPLATE_SOURCED_RULES,
  'state-readback': STATE_SOURCED_READBACK_RULES,
  'state-baseline': STATE_SOURCED_BASELINE_RULES,
  'state-cross-generation': STATE_SOURCED_CROSS_GENERATION_RULES,
  'state-derived': STATE_DERIVED_RULES,
};

export function rulesForProvenance(
  provenance: Exclude<RedactionProvenance, 'value-scan'>
): PathSourceRules {
  return RULES_BY_PROVENANCE[provenance];
}

/**
 * A claimed bag is shallow-copied so the result is never the caller's object, even when the value
 * scan returns its input by identity.
 */
export function redactForState<T>(bag: T, context: RedactionContext): T {
  refuseScopeAsPass(context.secrets);
  if (context.provenance === 'value-scan') {
    return redactSecretsForState(bag, context.secrets);
  }
  const { secrets, source, provenance, resourceType } = context;
  // Narrow by provenance, not field presence: a spread-built state-* context could carry a stray
  // `generation`.
  const claimed =
    (context.provenance === 'template-derived' ||
      context.provenance === 'template-sourced' ||
      context.provenance === 'state-derived') &&
    context.generation === 'same-generation';
  if (!claimed || !isPlainBag(bag)) {
    return redactAtProvenance(bag, secrets, source, provenance, false, undefined, resourceType);
  }
  const copy = shallowCopy(bag);
  const redacted = redactAtProvenance(
    copy,
    secrets,
    source,
    provenance,
    true,
    undefined,
    resourceType
  );
  return redacted === copy ? shallowCopy(copy) : redacted;
}

export function redactAtProvenance<T>(
  bag: T,
  secrets: RecordedSecretValues,
  source: object,
  provenance: Exclude<RedactionProvenance, 'value-scan'>,
  sameGeneration: boolean,
  recordedProperties?: object,
  resourceType?: string
): T {
  refuseScopeAsPass(secrets);
  const listKeys = listKeysOf(resourceType);
  const rules = RULES_BY_PROVENANCE[provenance];
  const scanned = redactSecretsForState(
    bag,
    secrets,
    source,
    listKeys.length > 0 ? { ...rules, listKeys } : rules,
    sameGeneration
  );
  const redacted = withMirrorsRedacted(resourceType, bag, scanned, source);
  return recordedProperties === undefined
    ? redacted
    : keepRecordedLiteralLeaves(bag, redacted, recordedProperties);
}

function refuseScopeAsPass(secrets: RecordedSecretValues): void {
  if (isRecordingScope(secrets)) {
    throw new Error(
      "Internal error: a bag was redacted for persistence with a recording scope; pass the scope's pass map instead."
    );
  }
}

function isPlainBag(bag: unknown): bag is object {
  if (Array.isArray(bag)) return true;
  if (bag === null || typeof bag !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(bag);
  return proto === Object.prototype || proto === null;
}

function shallowCopy<T extends object>(bag: T): T {
  return (Array.isArray(bag) ? [...bag] : { ...bag }) as T;
}
