/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  TRANSITION_ALIASES,
  TRANSITION_DATE_KEY,
  foldToleratedAliases,
} from './effective-items.js';
import {
  coerceCfnBoolean,
  configStringRefusal,
  requireConfigArray,
  requireConfigObject,
} from '../../config-shape.js';
import { coerceCfnNumber, isPlainObject, mergeLegacySingular } from './shared.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';

export const LIFECYCLE_RULE_PATH = 'AWS::S3::Bucket LifecycleConfiguration.Rules[]';
export const LIFECYCLE_FILTER_PATH = `${LIFECYCLE_RULE_PATH}.Filter`;
export const LIFECYCLE_TAG_FILTERS_PATH = `${LIFECYCLE_RULE_PATH}.TagFilters`;
export const LIFECYCLE_DEFAULT_STATUS = 'Enabled';
export const LIFECYCLE_STATUS_KEY = 'Status';

export interface LifecycleScope {
  prefix: string | undefined;
  tagFilters: Array<{ Key: string; Value: string }> | undefined;
  sizeGt: number | undefined;
  sizeLt: number | undefined;
}

export function lifecycleRuleScope(rule: Record<string, unknown>): LifecycleScope {
  const filter = rule['Filter'] as Record<string, unknown> | undefined;
  return {
    prefix: (filter?.['Prefix'] ?? rule['Prefix']) as string | undefined,
    tagFilters: (filter?.['TagFilters'] ?? rule['TagFilters']) as
      | Array<{ Key: string; Value: string }>
      | undefined,
    sizeGt: (filter?.['ObjectSizeGreaterThan'] ?? rule['ObjectSizeGreaterThan']) as
      | number
      | undefined,
    sizeLt: (filter?.['ObjectSizeLessThan'] ?? rule['ObjectSizeLessThan']) as number | undefined,
  };
}

function hasVersionCount(action: unknown): boolean {
  return isPlainObject(action) && action['NewerNoncurrentVersions'] != null;
}

export function lifecycleRuleIsPlainPrefixOnly(rule: Record<string, unknown>): boolean {
  if (rule['Filter'] != null) return false;
  // S3 requires Filter for a version count even when Prefix is the only selector.
  if (hasVersionCount(rule['NoncurrentVersionExpiration'])) return false;
  const transitions = rule['NoncurrentVersionTransitions'];
  const singular = rule['NoncurrentVersionTransition'];
  if (
    (transitions != null || singular != null) &&
    mergeLegacySingular(transitions, singular, IGNORE_REFUSAL_MESSAGE).some(hasVersionCount)
  )
    return false;
  const s = lifecycleRuleScope(rule);
  return (
    s.prefix !== undefined &&
    (s.tagFilters == null || s.tagFilters.length === 0) &&
    s.sizeGt === undefined &&
    s.sizeLt === undefined
  );
}

export function lifecycleUsesFilterForm(rules: Array<Record<string, unknown>>): boolean {
  return !rules.every(lifecycleRuleIsPlainPrefixOnly);
}

export const IGNORE_REFUSAL_MESSAGE = (): void => {};

export function lifecycleRuleRefused(rule: Record<string, unknown>): boolean {
  const rawFilter = rule['Filter'];
  if (
    rawFilter != null &&
    requireConfigObject(rawFilter, LIFECYCLE_FILTER_PATH, {
      onUnusable: IGNORE_REFUSAL_MESSAGE,
    }) === undefined
  ) {
    return true;
  }
  const filter = rawFilter as Record<string, unknown> | undefined;
  const rawTagFilters = filter?.['TagFilters'] ?? rule['TagFilters'];
  if (
    rawTagFilters != null &&
    requireConfigArray(rawTagFilters, LIFECYCLE_TAG_FILTERS_PATH, {
      onUnusable: IGNORE_REFUSAL_MESSAGE,
    }) === undefined
  ) {
    return true;
  }
  return (
    configStringRefusal(rule, 'Status', LIFECYCLE_DEFAULT_STATUS, LIFECYCLE_RULE_PATH) !== undefined
  );
}

export function deepSameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((element, index) => deepSameValue(element, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    if (keysA.length !== Object.keys(b).length) return false;
    return keysA.every((key) => Object.hasOwn(b, key) && deepSameValue(a[key], b[key]));
  }
  return false;
}

/**
 * Fold only timezone-independent date forms: `new Date(str)` can use the host zone, giving
 * different diffs per machine.
 */
export const TIMEZONE_INDEPENDENT_DATE =
  /^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

export function cfnDateToIso(value: unknown): string | undefined {
  let parsed: Date;
  if (typeof value === 'string') {
    if (!TIMEZONE_INDEPENDENT_DATE.test(value)) return undefined;
    parsed = parseCfnTimestamp(value);
  } else if (typeof value === 'number') {
    parsed = new Date(value);
  } else {
    return undefined;
  }
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export const LEGACY_SINGULAR_TRANSITIONS = [
  ['Transitions', 'Transition'],
  ['NoncurrentVersionTransitions', 'NoncurrentVersionTransition'],
] as const;

/**
 * A StorageClass collision (the wire drops the singular) is left unfolded so `cdkd drift` keeps
 * reporting it.
 */
export function foldLegacySingularTransitions(
  rule: Record<string, unknown>
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [pluralKey, singularKey] of LEGACY_SINGULAR_TRANSITIONS) {
    const singular = rule[singularKey];
    const hasSingular = isPlainObject(singular);
    const plural = rule[pluralKey];
    // The wire drops non-object plural elements even without a legacy singular, so the fold must
    // too.
    const needsFilter = Array.isArray(plural) && plural.some((element) => !isPlainObject(element));
    if (!hasSingular && !needsFilter) continue;
    let collided = false;
    const merged = mergeLegacySingular(plural, hasSingular ? singular : undefined, () => {
      collided = true;
    });
    out ??= { ...rule };
    if (collided) {
      if (needsFilter) out[pluralKey] = merged;
      continue;
    }
    out[pluralKey] = merged;
    if (hasSingular) delete out[singularKey];
  }
  return out ?? rule;
}

export function foldTransitionDate(item: Record<string, unknown>): Record<string, unknown> {
  const declared = item[TRANSITION_DATE_KEY];
  // Truthiness, as the applier reads it: a `0` date is not sent, so it must not be recorded as
  // 1970.
  if (!declared) return item;
  const iso = cfnDateToIso(declared);
  if (iso === undefined || iso === declared) return item;
  const out = { ...item };
  out[TRANSITION_DATE_KEY] = iso;
  return out;
}

export function dropEmptyTransitionLists(rule: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [pluralKey] of LEGACY_SINGULAR_TRANSITIONS) {
    const list = rule[pluralKey];
    if (!Array.isArray(list) || list.length > 0) continue;
    out ??= { ...rule };
    delete out[pluralKey];
  }
  return out ?? rule;
}

const EXPIRATION_SPELLINGS = ['ExpirationInDays', 'ExpirationDate', 'Expiration'] as const;

/**
 * 'visible' leaves wire-dropped members as declared (diff, record, settle proof); 'sent' folds
 * them away (post-write capture).
 */
export type LifecycleFoldMode = 'visible' | 'sent';

export function foldLifecycleExpiration(
  rule: Record<string, unknown>,
  mode: LifecycleFoldMode = 'visible'
): Record<string, unknown> {
  const declaredMarker = rule['ExpiredObjectDeleteMarker'];
  const ruleLevelMarker = coerceCfnBoolean(declaredMarker);
  if (declaredMarker !== undefined && ruleLevelMarker === undefined) return rule;
  if (
    rule['ExpirationInDays'] === undefined &&
    rule['ExpirationDate'] === undefined &&
    rule['Expiration'] === undefined &&
    declaredMarker === undefined
  ) {
    return rule;
  }

  const spellings = EXPIRATION_SPELLINGS.filter((key) => rule[key] != null);
  if (mode === 'visible' && (spellings.length > 1 || spellings.some((key) => !rule[key]))) {
    return rule;
  }

  const expiration = rule['ExpirationInDays'] || rule['ExpirationDate'] || rule['Expiration'];
  let days: unknown;
  let date: string | undefined;
  let marker: boolean | undefined;
  if (typeof expiration === 'number') {
    days = expiration;
  } else if (typeof expiration === 'string') {
    const iso = cfnDateToIso(expiration);
    if (iso === undefined) return rule;
    date = iso;
  } else if (isPlainObject(expiration)) {
    if (expiration['Days'] !== undefined) days = expiration['Days'];
    if (expiration['Date']) {
      const iso = cfnDateToIso(expiration['Date']);
      if (iso === undefined) return rule;
      date = iso;
    }
    const nested = expiration['ExpiredObjectDeleteMarker'];
    if (nested !== undefined) {
      if (typeof nested !== 'boolean') return rule;
      marker = nested;
    }
  } else if (expiration) {
    return rule;
  }

  if (ruleLevelMarker === true) {
    if (days !== undefined || date !== undefined) return rule;
    days = undefined;
    date = undefined;
    marker = true;
  }

  const out = { ...rule };
  delete out['ExpirationInDays'];
  delete out['ExpirationDate'];
  delete out['Expiration'];
  delete out['ExpiredObjectDeleteMarker'];
  if (days !== undefined) out['ExpirationInDays'] = days;
  if (date !== undefined) out['ExpirationDate'] = date;
  if (marker !== undefined) out['ExpiredObjectDeleteMarker'] = marker;
  return out;
}

export function foldNoncurrentVersionExpiration(
  rule: Record<string, unknown>,
  mode: LifecycleFoldMode = 'visible'
): Record<string, unknown> {
  const legacy = rule['NoncurrentVersionExpirationInDays'];
  if (legacy === undefined) return rule;
  const declaredObject = rule['NoncurrentVersionExpiration'];
  if (declaredObject !== undefined && !isPlainObject(declaredObject)) return rule;
  const out = { ...rule };
  delete out['NoncurrentVersionExpirationInDays'];
  if (isPlainObject(declaredObject)) {
    const days = coerceCfnNumber(legacy);
    const same = days !== undefined && days === coerceCfnNumber(declaredObject['NoncurrentDays']);
    return mode === 'sent' || same ? out : rule;
  }
  const days = coerceCfnNumber(legacy);
  if (days === undefined) return rule;
  out['NoncurrentVersionExpiration'] = { NoncurrentDays: days };
  return out;
}

/**
 * useFilterForm is decided across all rules: S3 forbids mixing V1 (top-level Prefix) and V2
 * (Filter) forms.
 */
export function foldLifecycleScope(
  rule: Record<string, unknown>,
  useFilterForm: boolean
): Record<string, unknown> {
  const { prefix, tagFilters, sizeGt, sizeLt } = lifecycleRuleScope(rule);
  const hasTags = tagFilters != null && tagFilters.length > 0;
  const componentCount =
    (hasTags ? 1 : 0) +
    (prefix !== undefined ? 1 : 0) +
    (sizeGt !== undefined ? 1 : 0) +
    (sizeLt !== undefined ? 1 : 0);

  let filter: Record<string, unknown> | undefined;
  if (componentCount > 1) {
    filter = {};
    if (prefix !== undefined) filter['Prefix'] = prefix;
    if (hasTags) filter['TagFilters'] = tagFilters;
    if (sizeGt !== undefined) filter['ObjectSizeGreaterThan'] = sizeGt;
    if (sizeLt !== undefined) filter['ObjectSizeLessThan'] = sizeLt;
  } else if (hasTags) {
    filter = { TagFilters: tagFilters };
  } else if (sizeGt !== undefined) {
    filter = { ObjectSizeGreaterThan: sizeGt };
  } else if (sizeLt !== undefined) {
    filter = { ObjectSizeLessThan: sizeLt };
  } else if (useFilterForm) {
    filter = { Prefix: prefix ?? '' };
  }

  const out = { ...rule };
  delete out['Filter'];
  delete out['Prefix'];
  delete out['TagFilters'];
  delete out['ObjectSizeGreaterThan'];
  delete out['ObjectSizeLessThan'];
  if (filter !== undefined) out['Filter'] = filter;
  else if (prefix !== undefined) out['Prefix'] = prefix;
  return out;
}

export function effectiveLifecycleConfiguration(
  config: unknown,
  mode: LifecycleFoldMode = 'visible'
): unknown {
  if (!isPlainObject(config)) return config;
  const rules = config['Rules'];
  if (!Array.isArray(rules)) return config;
  const objectRules = rules.filter(isPlainObject);
  // Fold nothing unless the wire sends the config as declared; folding a skipped Put would silence
  // its warning.
  if (objectRules.length !== rules.length || objectRules.length === 0) return config;
  if (objectRules.some(lifecycleRuleRefused)) return config;
  const useFilterForm = lifecycleUsesFilterForm(objectRules);
  return canonicalizeItemList(config, 'Rules', (rule) =>
    effectiveLifecycleRule(rule, useFilterForm, mode)
  );
}

export function effectiveLifecycleRule(
  rule: Record<string, unknown>,
  useFilterForm: boolean,
  mode: LifecycleFoldMode = 'visible'
): Record<string, unknown> {
  let out = foldLegacySingularTransitions(rule);
  out = canonicalizeItemList(out, 'Transitions', (t) =>
    foldTransitionDate(foldToleratedAliases(t, TRANSITION_ALIASES))
  );
  out = dropEmptyTransitionLists(out);
  out = foldLifecycleExpiration(out, mode);
  out = foldNoncurrentVersionExpiration(out, mode);
  out = foldLifecycleScope(out, useFilterForm);
  if (out[LIFECYCLE_STATUS_KEY] === undefined) {
    const withStatus = { ...out };
    withStatus[LIFECYCLE_STATUS_KEY] = LIFECYCLE_DEFAULT_STATUS;
    out = withStatus;
  }
  return deepSameValue(rule, out) ? rule : out;
}

/**
 * Keep the computed `[key]:`: gen-nested-key-coverage reads a named-member spread as delivering
 * the whole subtree.
 */
export function canonicalizeBlock(
  properties: Record<string, unknown>,
  key: string,
  fold: (block: unknown) => unknown
): Record<string, unknown> {
  const folded = fold(properties[key]);
  return folded === properties[key] ? properties : { ...properties, [key]: folded };
}

export function canonicalizeItemList(
  properties: Record<string, unknown>,
  key: string,
  fold: (item: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  const list = properties[key];
  if (!Array.isArray(list)) return properties;
  let changed = false;
  const mapped = list.map((element) => {
    if (!isPlainObject(element)) return element;
    const next = fold(element);
    if (next !== element) changed = true;
    return next;
  });
  return changed ? { ...properties, [key]: mapped } : properties;
}
