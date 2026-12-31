import { isDeepStrictEqual } from 'node:util';
import type {
  Rule,
  ApplicationConfig,
  AssociationConfig,
  CustomResponseBody,
  WebACL,
} from '@aws-sdk/client-wafv2';
import { definedAttributes } from '../../attribute-map.js';

/** AWS rejects `Description: ''`, which readCurrentState emits as a placeholder. */
export function sanitizeDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.length === 0) return undefined;
  return value as string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * AWS rejects an empty CustomResponseBodies map; omitting it means the same on this full-replace
 * call.
 */
export function customResponseBodiesForWire(
  value: unknown
): Record<string, CustomResponseBody> | undefined {
  if (isPlainObject(value) && Object.keys(value).length === 0) return undefined;
  return value as Record<string, CustomResponseBody> | undefined;
}

const DATA_PROTECTION_FALSE_DEFAULTS: readonly string[] = [
  'ExcludeRuleMatchDetails',
  'ExcludeRateBasedDetails',
];

/** Drop an echoed default `false` the baseline omits, or the whole-array compare reads it as drift. */
export function toCfnDataProtectionConfig(
  config: Record<string, unknown>,
  baseline: unknown
): Record<string, unknown> {
  const entries = config['DataProtections'];
  if (!Array.isArray(entries)) return config;
  const baseEntries =
    isPlainObject(baseline) && Array.isArray(baseline['DataProtections'])
      ? (baseline['DataProtections'] as unknown[])
      : [];
  return {
    ...config,
    DataProtections: entries.map((entry, i) => {
      if (!isPlainObject(entry)) return entry;
      const base = baseEntries[i];
      const converted: Record<string, unknown> = { ...entry };
      for (const key of DATA_PROTECTION_FALSE_DEFAULTS) {
        if (converted[key] === false && !(isPlainObject(base) && key in base)) {
          delete converted[key];
        }
      }
      return converted;
    }),
  };
}

/**
 * UpdateWebACL keeps an omitted ApplicationConfig and refuses any modified one, so send it only
 * when changed.
 */
export function applicationConfigForUpdate(
  next: unknown,
  previous: unknown
): ApplicationConfig | undefined {
  if (next === undefined || next === null) return undefined;
  if (isDeepStrictEqual(next, previous)) return undefined;
  return next as ApplicationConfig;
}

/**
 * `SearchStringBase64` exists only in CFn; the SDK takes bytes in `SearchString` and silently
 * drops the CFn key.
 */
function toSdkByteMatchStatement(
  byteMatchStatement: Record<string, unknown>
): Record<string, unknown> {
  const encoded = byteMatchStatement['SearchStringBase64'];
  if (typeof encoded !== 'string') return byteMatchStatement;

  const converted: Record<string, unknown> = { ...byteMatchStatement };
  delete converted['SearchStringBase64'];
  converted['SearchString'] = Uint8Array.from(Buffer.from(encoded, 'base64'));
  return converted;
}

/** CFn spells it `Arn`, the SDK `ARN`; the serializer silently drops `Arn`. */
const ARN_REFERENCE_STATEMENT_KEYS: readonly string[] = [
  'IPSetReferenceStatement',
  'RegexPatternSetReferenceStatement',
  'RuleGroupReferenceStatement',
];

/**
 * Must recurse into every SDK member typed `Statement` or `Statement[]`; extend this walk if AWS
 * adds one.
 */
function toSdkStatement(statement: Record<string, unknown>): Record<string, unknown> {
  const converted: Record<string, unknown> = { ...statement };

  const byteMatchStatement = converted['ByteMatchStatement'];
  if (isPlainObject(byteMatchStatement)) {
    converted['ByteMatchStatement'] = toSdkByteMatchStatement(byteMatchStatement);
  }

  for (const key of ARN_REFERENCE_STATEMENT_KEYS) {
    const reference = converted[key];
    if (!isPlainObject(reference) || !('Arn' in reference)) continue;
    const { Arn: arn, ...rest } = reference;
    converted[key] = { ...rest, ARN: arn };
  }

  const notStatement = converted['NotStatement'];
  if (isPlainObject(notStatement)) {
    const nested = notStatement['Statement'];
    if (isPlainObject(nested)) {
      converted['NotStatement'] = { ...notStatement, Statement: toSdkStatement(nested) };
    }
  }

  for (const key of ['AndStatement', 'OrStatement']) {
    const combined = converted[key];
    if (!isPlainObject(combined)) continue;
    const nested = combined['Statements'];
    if (!Array.isArray(nested)) continue;
    converted[key] = {
      ...combined,
      Statements: nested.map((item) => (isPlainObject(item) ? toSdkStatement(item) : item)),
    };
  }

  for (const key of ['RateBasedStatement', 'ManagedRuleGroupStatement']) {
    const scoping = converted[key];
    if (!isPlainObject(scoping)) continue;
    const nested = scoping['ScopeDownStatement'];
    if (!isPlainObject(nested)) continue;
    converted[key] = { ...scoping, ScopeDownStatement: toSdkStatement(nested) };
  }

  return converted;
}

/** A truthy non-array passes through so AWS fails loudly; `[]` would silently wipe every rule. */
export function toSdkRules(rules: unknown): Rule[] {
  if (!rules) return [];
  if (!Array.isArray(rules)) return rules as unknown as Rule[];
  return rules.map((rule) => {
    if (!isPlainObject(rule)) return rule as unknown as Rule;
    const statement = rule['Statement'];
    if (!isPlainObject(statement)) return rule as unknown as Rule;
    return { ...rule, Statement: toSdkStatement(statement) } as unknown as Rule;
  });
}

/**
 * Emit the baseline string verbatim when it encodes the same bytes: re-encoding drifts, and UTF-8
 * decoding is lossy.
 */
function toCfnByteMatchStatement(
  byteMatchStatement: Record<string, unknown>,
  baseline: unknown
): Record<string, unknown> {
  const raw = byteMatchStatement['SearchString'];
  if (raw === undefined) return byteMatchStatement;

  const bytes =
    raw instanceof Uint8Array
      ? Buffer.from(raw)
      : typeof raw === 'string'
        ? Buffer.from(raw, 'utf8')
        : undefined;
  if (!bytes) return byteMatchStatement;

  const base = isPlainObject(baseline) ? baseline : undefined;
  const baseEncoded = base?.['SearchStringBase64'];
  const basePlain = base?.['SearchString'];

  const converted: Record<string, unknown> = { ...byteMatchStatement };
  delete converted['SearchString'];
  delete converted['SearchStringBase64'];

  if (typeof baseEncoded === 'string' && Buffer.from(baseEncoded, 'base64').equals(bytes)) {
    converted['SearchStringBase64'] = baseEncoded;
    return converted;
  }
  if (typeof basePlain === 'string' && Buffer.from(basePlain, 'utf8').equals(bytes)) {
    converted['SearchString'] = basePlain;
    return converted;
  }

  if (typeof baseEncoded === 'string') {
    converted['SearchStringBase64'] = bytes.toString('base64');
    return converted;
  }
  const utf8 = bytes.toString('utf8');
  if (Buffer.from(utf8, 'utf8').equals(bytes)) {
    converted['SearchString'] = utf8;
  } else {
    converted['SearchStringBase64'] = bytes.toString('base64');
  }
  return converted;
}

function toCfnStatement(
  statement: Record<string, unknown>,
  baseline: unknown
): Record<string, unknown> {
  const converted: Record<string, unknown> = { ...statement };
  const base = isPlainObject(baseline) ? baseline : undefined;

  const byteMatchStatement = converted['ByteMatchStatement'];
  if (isPlainObject(byteMatchStatement)) {
    converted['ByteMatchStatement'] = toCfnByteMatchStatement(
      byteMatchStatement,
      base?.['ByteMatchStatement']
    );
  }

  for (const key of ARN_REFERENCE_STATEMENT_KEYS) {
    const reference = converted[key];
    if (!isPlainObject(reference) || !('ARN' in reference)) continue;
    const { ARN: arn, ...rest } = reference;
    converted[key] = { ...rest, Arn: arn };
  }

  const notStatement = converted['NotStatement'];
  if (isPlainObject(notStatement)) {
    const nested = notStatement['Statement'];
    if (isPlainObject(nested)) {
      const baseNot = base?.['NotStatement'];
      converted['NotStatement'] = {
        ...notStatement,
        Statement: toCfnStatement(
          nested,
          isPlainObject(baseNot) ? baseNot['Statement'] : undefined
        ),
      };
    }
  }

  for (const key of ['AndStatement', 'OrStatement']) {
    const combined = converted[key];
    if (!isPlainObject(combined)) continue;
    const nested = combined['Statements'];
    if (!Array.isArray(nested)) continue;
    const baseCombined = base?.[key];
    const baseList =
      isPlainObject(baseCombined) && Array.isArray(baseCombined['Statements'])
        ? (baseCombined['Statements'] as unknown[])
        : undefined;
    converted[key] = {
      ...combined,
      Statements: nested.map((item, i) =>
        isPlainObject(item) ? toCfnStatement(item, baseList?.[i]) : item
      ),
    };
  }

  for (const key of ['RateBasedStatement', 'ManagedRuleGroupStatement']) {
    const scoping = converted[key];
    if (!isPlainObject(scoping)) continue;
    const nested = scoping['ScopeDownStatement'];
    if (!isPlainObject(nested)) continue;
    const baseScoping = base?.[key];
    converted[key] = {
      ...scoping,
      ScopeDownStatement: toCfnStatement(
        nested,
        isPlainObject(baseScoping) ? baseScoping['ScopeDownStatement'] : undefined
      ),
    };
  }

  return converted;
}

export function toCfnRules(rules: unknown, baselineRules: unknown): unknown[] {
  if (!Array.isArray(rules)) return [];
  const baseList = Array.isArray(baselineRules) ? (baselineRules as unknown[]) : undefined;
  return rules.map((rule, i) => {
    if (!isPlainObject(rule)) return rule;
    const statement = rule['Statement'];
    if (!isPlainObject(statement)) return rule;
    const baseRule = baseList?.[i];
    return {
      ...rule,
      Statement: toCfnStatement(
        statement,
        isPlainObject(baseRule) ? baseRule['Statement'] : undefined
      ),
    };
  });
}

export function webAclAttributes(
  arn: string,
  id: string | undefined,
  webAcl: Pick<WebACL, 'LabelNamespace' | 'Capacity'> | undefined
): Record<string, unknown> {
  return definedAttributes({
    Arn: arn,
    Id: id,
    LabelNamespace: webAcl?.LabelNamespace,
    Capacity:
      typeof webAcl?.Capacity === 'number' && Number.isFinite(webAcl.Capacity)
        ? webAcl.Capacity
        : undefined,
  });
}

/** AWS refuses an empty RequestBody map, which CloudFormation accepts and sends as none. */
export function associationConfigForWire(value: unknown): AssociationConfig | undefined {
  if (isPlainObject(value) && isPlainObject(value['RequestBody'])) {
    const { RequestBody: body, ...rest } = value;
    if (Object.keys(body as object).length === 0) return rest as AssociationConfig;
  }
  return value as AssociationConfig | undefined;
}
