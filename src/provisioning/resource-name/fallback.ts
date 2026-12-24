import { generateResourceName } from './generate.js';
import { FALLBACK_NAME_RULES, type GeneratedNameRule } from './fallback-rules.js';
import { stackScopeStore } from './stack-scope.js';

export interface GeneratedNameInput {
  zoneId?: string;
  properties?: Record<string, unknown>;
}

function scopeHasStackInstanceId(): boolean {
  return stackScopeStore.getStore()?.stackInstanceId !== undefined;
}

function withSeparator(rule: GeneratedNameRule, name: string): string {
  return rule.separator === undefined ? name : name.replaceAll('-', rule.separator);
}

function deriveRuleName(
  rule: GeneratedNameRule,
  logicalId: string,
  input: GeneratedNameInput
): string | undefined {
  if (rule.zoneSuffix === true) {
    if (input.zoneId === undefined || input.zoneId === '') return undefined;
    const suffix = `--${input.zoneId}--x-s3`;
    const base = generateResourceName(logicalId, {
      ...rule.options,
      maxLength: rule.options.maxLength - suffix.length,
    });
    return `${base}${suffix}`;
  }
  const suffix = rule.nameSuffix?.(input.properties ?? {}) ?? '';
  const reserved = (rule.reservedLength?.(input.properties ?? {}) ?? 0) + suffix.length;
  const options =
    reserved > 0 ? { ...rule.options, maxLength: rule.options.maxLength - reserved } : rule.options;
  const name = `${rule.prefix ?? ''}${withSeparator(rule, generateResourceName(logicalId, options))}${suffix}`;
  const prefixes =
    rule.refusedPrefix === undefined
      ? []
      : typeof rule.refusedPrefix === 'string'
        ? [rule.refusedPrefix]
        : rule.refusedPrefix;
  return withoutRefusedPrefixes(name, prefixes);
}

/** Repeats because dropping one prefix's last character can expose another (`amazonnx`). */
export function withoutRefusedPrefixes(name: string, prefixes: readonly string[]): string {
  if (prefixes.some((p) => p === '')) {
    throw new Error('cdkd internal error: a generated-name rule refuses an empty prefix');
  }
  let out = name;
  for (;;) {
    const refused = prefixes.find((p) => out.toLowerCase().startsWith(p.toLowerCase()));
    if (refused === undefined) return out;
    out = `${out.slice(0, refused.length - 1)}${out.slice(refused.length)}`;
  }
}

export function generatedNameFor(
  resourceType: string,
  logicalId: string,
  input: GeneratedNameInput = {}
): string {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule === undefined) {
    throw new Error(`cdkd internal error: ${resourceType} has no generated-name rule`);
  }
  // Not before the state read: `generateResourceName` refuses that scope.
  if (
    rule.legacy?.sdk === 'logicalId' &&
    !scopeHasStackInstanceId() &&
    stackScopeStore.getStore()?.beforeStateRead !== true
  ) {
    return logicalId;
  }
  const name = deriveRuleName(rule, logicalId, input);
  if (name === undefined) {
    throw new Error(`cdkd internal error: the generated ${resourceType} name needs a zone id`);
  }
  return name;
}

/** The name an SDK create derives for a template that names nothing; undefined otherwise. */
export function derivedSdkCreateName(
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule === undefined || rule.zoneSuffix === true) return undefined;
  const container = nameContainer(rule, properties);
  if (container === undefined || container[rule.nameProperty]) return undefined;
  if (rule.topLevelName !== undefined && properties[rule.topLevelName]) return undefined;
  try {
    return generatedNameFor(resourceType, logicalId, { properties });
  } catch {
    return undefined;
  }
}

/** Whether the type's SDK provider names a legacy stack's resource by its logical id. */
export function hasLegacySdkLogicalIdName(resourceType: string): boolean {
  return FALLBACK_NAME_RULES[resourceType]?.legacy?.sdk === 'logicalId';
}

/** The name `generatedNameFor` gives in the current stack scope; undefined outside one. */
export function generatedNameInScope(resourceType: string, logicalId: string): string | undefined {
  const scope = stackScopeStore.getStore();
  if (scope === undefined || scope.beforeStateRead === true) return undefined;
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule === undefined || rule.zoneSuffix === true) return undefined;
  return generatedNameFor(resourceType, logicalId);
}

function nameContainer(
  rule: GeneratedNameRule,
  properties: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (rule.nestedIn === undefined) return properties;
  const nested = properties[rule.nestedIn];
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : undefined;
}

/** Whether the name sits in a block that is present and names nothing, at any spelling. */
export function lacksNestedName(
  resourceType: string,
  properties: Record<string, unknown>
): boolean {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule?.nestedIn === undefined) return false;
  const container = nameContainer(rule, properties);
  if (container === undefined || container[rule.nameProperty]) return false;
  return rule.topLevelName === undefined || !properties[rule.topLevelName];
}

function directoryBucketZoneId(properties: Record<string, unknown>): string | undefined {
  const location = properties['LocationName'];
  if (typeof location !== 'string') return undefined;
  const zone = location.replace(/--x-s3$/, '');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*-az[0-9]+$/.test(zone) ? zone : undefined;
}

export function applyDefaultNameForFallback(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  underivable: 'refuse' | 'omit' = 'refuse'
): Record<string, unknown> {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (!rule) return properties;

  const container = nameContainer(rule, properties);
  if (container === undefined) return properties;

  if (container[rule.nameProperty]) return properties;
  if (rule.topLevelName !== undefined && properties[rule.topLevelName]) return properties;

  let generatedName: string | undefined;
  const legacy = scopeHasStackInstanceId() ? undefined : rule.legacy?.cloudControl;
  if (legacy === 'none') return properties;
  if (legacy !== undefined) {
    generatedName = withSeparator(rule, generateResourceName(logicalId, legacy));
  } else {
    const zoneId = rule.zoneSuffix === true ? directoryBucketZoneId(properties) : undefined;
    generatedName = deriveRuleName(rule, logicalId, {
      properties,
      ...(zoneId !== undefined && { zoneId }),
    });
  }
  if (generatedName === undefined) {
    if (underivable === 'omit') return properties;
    const location =
      properties['LocationName'] === undefined
        ? 'the resource declares no LocationName'
        : 'its LocationName is not a zone id such as use1-az5';
    throw new Error(
      `${logicalId} (${resourceType}): cdkd cannot generate a ${rule.nameProperty} for the ` +
        `Cloud Control create. A directory bucket's name must end with --<zone id>--x-s3, and ` +
        `${location}. Set LocationName to the zone id, or declare ${rule.nameProperty}.`
    );
  }

  if (rule.nestedIn !== undefined) {
    return {
      ...properties,
      [rule.nestedIn]: { ...container, [rule.nameProperty]: generatedName },
    };
  }
  return {
    ...properties,
    [rule.nameProperty]: generatedName,
  };
}

export function fallbackNameRuleTypes(): string[] {
  return Object.keys(FALLBACK_NAME_RULES);
}

// A Cloud Control UPDATE must not send the generated name: the patch would `add` it, which can
// rename an imported resource or be refused.
export function fallbackNamePropertyFor(resourceType: string): string | undefined {
  const rule = FALLBACK_NAME_RULES[resourceType];
  return rule?.nestedIn === undefined ? rule?.nameProperty : undefined;
}

export function fallbackNamePathFor(resourceType: string): readonly string[] | undefined {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule === undefined) return undefined;
  return rule.nestedIn === undefined ? [rule.nameProperty] : [rule.nestedIn, rule.nameProperty];
}

export function withoutGeneratedFallbackName(
  resourceType: string,
  resolvedProps: Record<string, unknown>,
  prepared: Record<string, unknown>
): Record<string, unknown> {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule?.nestedIn !== undefined) {
    const outer = rule.nestedIn;
    const resolvedInner = nameContainer(rule, withoutEmptyNestedName(resourceType, resolvedProps));
    const preparedInner = nameContainer(rule, prepared);
    if (resolvedInner === undefined || preparedInner === undefined) return prepared;
    const inner = withoutGeneratedFallbackNameAt(rule.nameProperty, resolvedInner, preparedInner);
    return inner === preparedInner ? prepared : { ...prepared, [outer]: inner };
  }
  const nameProperty = fallbackNamePropertyFor(resourceType);
  if (nameProperty === undefined) return prepared;
  return withoutGeneratedFallbackNameAt(nameProperty, resolvedProps, prepared);
}

/**
 * CloudFormation generates a nested name for `''` as for an omitted one (measured for Glue
 * databases and tables), so compare and update both as omitted.
 */
export function withoutEmptyNestedName(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule?.nestedIn === undefined) return properties;
  let out = properties;
  const container = nameContainer(rule, properties);
  if (container?.[rule.nameProperty] === '') {
    const { [rule.nameProperty]: _empty, ...rest } = container;
    out = { ...out, [rule.nestedIn]: rest };
  }
  if (rule.topLevelName !== undefined && out[rule.topLevelName] === '') {
    const { [rule.topLevelName]: _empty, ...rest } = out;
    out = rest;
  }
  return out;
}

function withoutGeneratedFallbackNameAt(
  nameProperty: string,
  resolvedProps: Record<string, unknown>,
  prepared: Record<string, unknown>
): Record<string, unknown> {
  if (resolvedProps[nameProperty] || !(nameProperty in prepared)) {
    return prepared;
  }
  const restored = { ...prepared };
  if (nameProperty in resolvedProps) {
    restored[nameProperty] = resolvedProps[nameProperty];
  } else {
    delete restored[nameProperty];
  }
  return restored;
}

/**
 * An entry here or a rule without `notAdopted` ADMITS the type to orphan adoption; check
 * `ADOPTION_REFUSED_TYPES`' three tests first.
 */
export function explicitNamePropertyFor(resourceType: string): string | undefined {
  const rule = FALLBACK_NAME_RULES[resourceType];
  if (rule !== undefined && rule.notAdopted !== true) return rule.nameProperty;
  return ADOPTION_ONLY_NAME_PROPERTIES[resourceType];
}

/**
 * Generates no names, but ADMITS the type to adoption. A wrong property reads as unnamed, and
 * adoption can then REPLACE (delete) the resource.
 */
const ADOPTION_ONLY_NAME_PROPERTIES: Record<string, string> = {
  'AWS::Events::EventBus': 'Name',
};

export function alternateNamePropertiesFor(resourceType: string): readonly string[] {
  return resourceType === 'AWS::S3::Bucket' ? ['BucketNamePrefix'] : [];
}
