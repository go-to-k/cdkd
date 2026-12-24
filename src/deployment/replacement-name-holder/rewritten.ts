import { mentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import { alternateNamePropertiesFor } from '../../provisioning/resource-name.js';
import {
  applyDefaultNameForFallback,
  explicitNamePropertyFor,
  fallbackNamePathFor,
  lacksNestedName,
  fallbackNamePropertyFor,
  generatedNameInScope,
  hasLegacySdkLogicalIdName,
  generateResourceNameWithFallback,
  getCurrentSkipPrefix,
  getCurrentStackInstanceId,
  withSkipPrefix,
} from '../../provisioning/resource-name.js';
import { withDerivedNameMasks } from '../../provisioning/masked-retry-logger.js';
import {
  ownEntry,
  SENT_NAME_REWRITTEN,
  ASCII_CASE_INSENSITIVE_NAME_TYPES,
  CASE_INSENSITIVE_NAME_TYPES,
  GENERATED_NAME_VERBATIM,
} from './name-keys.js';
import {
  valueAt,
  holderIdNames,
  nestedNameIdNames,
  DERIVED_GENERATED_NAMES,
} from './holder-probe.js';
import { type ReplacementNameChange, replacementCreateAdoptsName } from './deploy-name.js';

export type ReplayPrefixChoice =
  | { readonly kind: 'not-applicable' }
  | {
      readonly kind: 'reproduced';
      readonly skipPrefix: boolean;
      readonly recorded: boolean;
      readonly property: string;
      /** PLAINTEXT, possibly secret-derived. */
      readonly declared: string;
      readonly names: { readonly skipped: string; readonly kept: string };
    }
  | {
      readonly kind: 'unreproduced';
      readonly skipPrefix: boolean;
      readonly property: string;
      readonly declared: string | undefined;
      readonly names: { readonly skipped: string; readonly kept: string } | undefined;
    };

/** Call in the replay's async scope (stack name, recorded prefix flag). */
export function replayPrefixChoice(input: {
  resourceType: string;
  properties: Record<string, unknown> | undefined;
  logicalId: unknown;
  physicalId: unknown;
  via: ProvisionedBy | undefined;
}): ReplayPrefixChoice {
  const rewrite = ownEntry(SENT_NAME_REWRITTEN, input.resourceType);
  if (rewrite === undefined || input.via === 'cc-api') return { kind: 'not-applicable' };
  const raw = input.properties?.[rewrite.property];
  // `null` is not "no name": the generator passes it through, unlike undefined or ''.
  if (raw === undefined || raw === '') return { kind: 'not-applicable' };
  const recorded = getCurrentSkipPrefix();
  const property = rewrite.property;
  const declared = valueAt(input.properties, [property]);
  if (
    declared === undefined ||
    typeof input.logicalId !== 'string' ||
    typeof input.physicalId !== 'string' ||
    input.physicalId === ''
  ) {
    return { kind: 'unreproduced', skipPrefix: recorded, property, declared, names: undefined };
  }
  const [skipped = '', kept = ''] = rewrittenNameSpellings(
    input.resourceType,
    declared,
    input.logicalId
  );
  const fold = CASE_INSENSITIVE_NAME_TYPES.has(input.resourceType)
    ? (value: string): string => value.toLowerCase()
    : (value: string): string => value;
  const id = fold(input.physicalId);
  const names = { skipped, kept };
  const reproduces = (skip: boolean): boolean => {
    const name = skip ? names.skipped : names.kept;
    return name !== '' && holderIdNames(id, fold(name));
  };
  const decided = { recorded, property, declared, names };
  if (reproduces(recorded)) return { kind: 'reproduced', skipPrefix: recorded, ...decided };
  if (reproduces(!recorded)) return { kind: 'reproduced', skipPrefix: !recorded, ...decided };
  return { kind: 'unreproduced', skipPrefix: recorded, property, declared, names };
}

export function rewrittenNameSpellings(
  resourceType: string,
  declared: string,
  logicalId: unknown
): string[] {
  const rewrite = ownEntry(SENT_NAME_REWRITTEN, resourceType);
  if (rewrite === undefined || declared === '' || typeof logicalId !== 'string') return [];
  return [true, false].map((skip) =>
    withSkipPrefix(skip, () =>
      generateResourceNameWithFallback(declared, logicalId, { maxLength: rewrite.maxLength })
    )
  );
}

function sentRewrittenName(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  logicalId: string
): { property: string; declared: string; sent: string } | undefined {
  const rewrite = ownEntry(SENT_NAME_REWRITTEN, resourceType);
  if (rewrite === undefined) return undefined;
  const declared = properties?.[rewrite.property];
  if (typeof declared !== 'string' || declared === '') return undefined;
  const sent = generateResourceNameWithFallback(declared, logicalId, {
    maxLength: rewrite.maxLength,
  });
  return { property: rewrite.property, declared, sent };
}

const ELBV2_ARN_NAME =
  /^arn:[^:]+:elasticloadbalancing:[^:]*:[^:]*:(?:loadbalancer\/(?:app|net|gwy)\/|targetgroup\/)([^/]+)\/[^/]+$/;

export function replacementSentNameMoves(input: {
  oldResourceType: string;
  newResourceType: string;
  createdVia: ProvisionedBy | undefined;
  desiredProperties: Record<string, unknown> | undefined;
  physicalId: string;
  logicalId: string;
}): ReplacementNameChange | undefined {
  if (input.oldResourceType !== input.newResourceType) return undefined;
  if (!replacementCreateAdoptsName(input.newResourceType, input.createdVia)) return undefined;
  const sent = sentRewrittenName(input.newResourceType, input.desiredProperties, input.logicalId);
  if (sent === undefined || mentionsDynamicReference(sent.declared)) return undefined;
  const held = ELBV2_ARN_NAME.exec(input.physicalId)?.[1];
  if (held === undefined || held === sent.sent) return undefined;
  return {
    property: sent.property,
    desiredName: sent.sent,
    heldName: held,
    heldProperty: sent.property,
    physicalId: input.physicalId,
  };
}

/** Both routes send the generated name of a type named inside a block verbatim. */
function generatedNestedName(
  resourceType: string,
  createdVia: ProvisionedBy | undefined,
  desired: Record<string, unknown> | undefined,
  logicalId: string
): { property: string; name: string } | undefined {
  const path = fallbackNamePathFor(resourceType);
  const bag = desired ?? {};
  if (path === undefined || !lacksNestedName(resourceType, bag)) return undefined;
  const name =
    createdVia === 'cc-api'
      ? valueAt(applyDefaultNameForFallback(logicalId, resourceType, bag, 'omit'), path)
      : ownEntry(DERIVED_GENERATED_NAMES, resourceType)?.derive(logicalId);
  return name === undefined ? undefined : { property: path.join('.'), name };
}

// Glue allows one start trigger per workflow, so a new copy cannot be created beside the old one.
function holdsWorkflowStartSlot(
  resourceType: string,
  desired: Record<string, unknown> | undefined
): boolean {
  return (
    resourceType === 'AWS::Glue::Trigger' &&
    desired?.['WorkflowName'] !== undefined &&
    desired['Type'] !== 'CONDITIONAL'
  );
}

function generatedReplacementName(
  resourceType: string,
  createdVia: ProvisionedBy | undefined,
  desired: Record<string, unknown> | undefined,
  logicalId: string
): { property: string; name: string } | undefined {
  const declared = (property: string): boolean => {
    const value = desired?.[property];
    return value !== undefined && value !== null && value !== '';
  };
  if (alternateNamePropertiesFor(resourceType).some(declared)) return undefined;
  const nested = generatedNestedName(resourceType, createdVia, desired, logicalId);
  if (nested !== undefined) return nested;
  if (holdsWorkflowStartSlot(resourceType, desired)) return undefined;
  const fallbackProperty = fallbackNamePropertyFor(resourceType);
  // These SDK providers send `generatedNameFor`'s name verbatim; only its legacy-stack arm differs.
  if (createdVia !== 'cc-api' && hasLegacySdkLogicalIdName(resourceType)) {
    if (fallbackProperty === undefined || desired?.[fallbackProperty] !== undefined)
      return undefined;
    const name = generatedNameInScope(resourceType, logicalId);
    return name === undefined ? undefined : { property: fallbackProperty, name };
  }
  if (createdVia === 'cc-api' || GENERATED_NAME_VERBATIM.has(resourceType)) {
    if (fallbackProperty === undefined || declared(fallbackProperty)) return undefined;
    const name = applyDefaultNameForFallback(logicalId, resourceType, desired ?? {}, 'omit')[
      fallbackProperty
    ];
    return typeof name === 'string' ? { property: fallbackProperty, name } : undefined;
  }
  const rewrite = ownEntry(SENT_NAME_REWRITTEN, resourceType);
  if (rewrite !== undefined) {
    if (declared(rewrite.property)) return undefined;
    return {
      property: rewrite.property,
      name: generateResourceNameWithFallback(undefined, logicalId, {
        maxLength: rewrite.maxLength,
      }),
    };
  }
  const derived = ownEntry(DERIVED_GENERATED_NAMES, resourceType);
  const property = explicitNamePropertyFor(resourceType);
  if (derived === undefined || property === undefined || declared(property)) return undefined;
  return { property, name: derived.derive(logicalId) };
}

/** The caller must bind the next name generation. */
export function replacementGeneratedNameMoves(input: {
  oldResourceType: string;
  newResourceType: string;
  /** The route that made the old resource: it decides how its id is spelled. */
  oldVia?: ProvisionedBy | undefined;
  createdVia: ProvisionedBy | undefined;
  desiredProperties: Record<string, unknown> | undefined;
  physicalId: string;
  logicalId: string;
}): ReplacementNameChange | undefined {
  if (input.oldResourceType !== input.newResourceType) return undefined;
  // Without an instance id the name never moves, except from an import under another nested name.
  const nested = (fallbackNamePathFor(input.newResourceType)?.length ?? 0) > 1;
  if (getCurrentStackInstanceId() === undefined && !nested) return undefined;
  const generated = generatedReplacementName(
    input.newResourceType,
    input.createdVia,
    input.desiredProperties,
    input.logicalId
  );
  if (generated === undefined || generated.name === '') return undefined;
  const fold = CASE_INSENSITIVE_NAME_TYPES.has(input.newResourceType)
    ? (value: string): string => value.toLowerCase()
    : // Glue folds a database name too.
      ASCII_CASE_INSENSITIVE_NAME_TYPES.has(input.newResourceType) ||
        input.newResourceType === 'AWS::Glue::Database'
      ? (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase())
      : (value: string): string => value;
  const byId = nestedNameIdNames(
    input.newResourceType,
    input.physicalId,
    generated.name,
    input.desiredProperties,
    input.oldVia,
    fold
  );
  // The name may be the same one, so keep the order that always works.
  if (byId === 'unknown' && getCurrentStackInstanceId() === undefined) return undefined;
  if (
    input.physicalId === '' ||
    (byId === undefined
      ? holderIdNames(fold(input.physicalId), fold(generated.name))
      : byId === true)
  ) {
    return undefined;
  }
  return {
    property: generated.property,
    desiredName: generated.name,
    heldName: undefined,
    heldProperty: undefined,
    physicalId: input.physicalId,
    generated: true,
  };
}

/**
 * A rewritten secret-derived name escapes the plaintext masker; mask the spellings under both
 * prefix flags.
 */
export function maskRewrittenSentName(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  logicalId: string,
  base: (text: string) => string
): (text: string) => string {
  const sent = sentRewrittenName(resourceType, properties, logicalId);
  if (sent === undefined) return base;
  const spellings = [sent.sent, ...rewrittenNameSpellings(resourceType, sent.declared, logicalId)];
  const quiet = { debug: (): void => undefined, warn: (): void => undefined };
  return withDerivedNameMasks(
    quiet,
    {
      mask: base,
      value: (value: unknown) => base(String(value)),
      debug: quiet.debug,
      warn: quiet.warn,
    },
    spellings.map((spelling) => [sent.declared, spelling] as const)
  ).mask;
}

export function reverseReplacementRewrittenNameTypes(): Readonly<
  Record<string, { readonly property: string; readonly maxLength: number }>
> {
  return SENT_NAME_REWRITTEN;
}

export function reverseReplacementCaseInsensitiveTypes(): readonly string[] {
  return [...CASE_INSENSITIVE_NAME_TYPES].sort();
}

export function reverseReplacementVerbatimGeneratedTypes(): readonly string[] {
  return [...GENERATED_NAME_VERBATIM].sort();
}

export function reverseReplacementTrustsGeneratedName(resourceType: string): boolean {
  return GENERATED_NAME_VERBATIM.has(resourceType);
}
