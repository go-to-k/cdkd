import { maskDeep, type MaskedLogSinks } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { ApiGatewayV2Provider } from '../apigatewayv2-provider.js';

/**
 * CFn and SDK shapes differ, and the SDK serializer silently drops the CFn one. CFn allows a
 * number/boolean `Source`, so coerce it.
 */
export function toSdkResponseParameters(
  this: ApiGatewayV2Provider,
  value: unknown,
  log: MaskedLogSinks
): Record<string, Record<string, string>> | undefined {
  const maskSecrets: SecretMasker = log.mask;
  // Mask every leaf and key before `JSON.stringify`: escaping hides a secret from the line-level
  // mask.
  const maskLeaf = (value: unknown): unknown => maskDeep(value, maskSecrets);
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return value as Record<string, Record<string, string>>;
  }

  const out: Record<string, Record<string, string>> = {};
  for (const [statusCode, block] of Object.entries(value as Record<string, unknown>)) {
    if (block == null || typeof block !== 'object' || Array.isArray(block)) {
      out[statusCode] = block as Record<string, string>;
      continue;
    }
    const entries = (block as Record<string, unknown>)['ResponseParameters'];
    if (!Array.isArray(entries)) {
      out[statusCode] = block as Record<string, string>;
      continue;
    }
    const mapped: Record<string, string> = {};
    for (const entry of entries) {
      const destination =
        entry != null && typeof entry === 'object' && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)['Destination']
          : undefined;
      const source =
        entry != null && typeof entry === 'object' && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)['Source']
          : undefined;
      const coerced =
        typeof source === 'string'
          ? source
          : typeof source === 'number' || typeof source === 'boolean'
            ? String(source)
            : undefined;
      if (typeof destination !== 'string' || coerced === undefined) {
        log.warn(
          `AWS::ApiGatewayV2::Integration ResponseParameters['${maskSecrets(statusCode)}'] has ` +
            `an entry cdkd cannot deliver (Destination must be a string and Source a string / ` +
            `number / boolean; got ${JSON.stringify(maskLeaf(destination))} / ` +
            `${JSON.stringify(maskLeaf(source))}); skipping that entry.`
        );
        continue;
      }
      mapped[destination] = coerced;
    }
    out[statusCode] = mapped;
  }
  return out;
}

/**
 * Drift compares arrays positionally and AWS does not order maps: mirror the declared spelling,
 * order and scalar types, then sort the rest.
 */
export function toCfnResponseParameters(
  this: ApiGatewayV2Provider,
  value: Record<string, Record<string, string>> | undefined,
  declared?: unknown
): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  const declaredBlocks =
    declared != null && typeof declared === 'object' && !Array.isArray(declared)
      ? (declared as Record<string, unknown>)
      : undefined;
  const out: Record<string, unknown> = {};
  for (const [statusCode, flat] of Object.entries(value)) {
    if (flat == null || typeof flat !== 'object' || Array.isArray(flat)) continue;
    const declaredBlock = declaredBlocks?.[statusCode];
    const declaredIsBlock =
      declaredBlock != null && typeof declaredBlock === 'object' && !Array.isArray(declaredBlock);
    const declaredEntries = declaredIsBlock
      ? (declaredBlock as Record<string, unknown>)['ResponseParameters']
      : undefined;
    if (declaredIsBlock && !Array.isArray(declaredEntries)) {
      out[statusCode] = flat;
      continue;
    }
    out[statusCode] = {
      ResponseParameters: this.mirrorDeclaredResponsePairs(flat, declaredEntries),
    };
  }
  return out;
}

export function mirrorDeclaredResponsePairs(
  this: ApiGatewayV2Provider,
  flat: Record<string, string>,
  declaredEntries: unknown
): Array<{ Destination: string; Source: unknown }> {
  const remaining = new Map(Object.entries(flat));
  const pairs: Array<{ Destination: string; Source: unknown }> = [];
  if (Array.isArray(declaredEntries)) {
    for (const entry of declaredEntries) {
      if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const destination = (entry as Record<string, unknown>)['Destination'];
      if (typeof destination !== 'string' || !remaining.has(destination)) continue;
      const awsSource = remaining.get(destination)!;
      remaining.delete(destination);
      const declaredSource = (entry as Record<string, unknown>)['Source'];
      const declaredDenotesSame =
        (typeof declaredSource === 'number' || typeof declaredSource === 'boolean') &&
        String(declaredSource) === awsSource;
      pairs.push({
        Destination: destination,
        Source: declaredDenotesSame ? declaredSource : awsSource,
      });
    }
  }
  for (const [destination, source] of [...remaining.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    pairs.push({ Destination: destination, Source: source });
  }
  return pairs;
}

type SdkResponseParameters = Record<string, Record<string, string>>;

/**
 * For `drift --revert`: UpdateIntegration merges both levels, so a dropped status code goes out as
 * `{}` and a dropped parameter as an empty string.
 */
export function responseParametersWithRemovals(
  next: SdkResponseParameters | undefined,
  previous: SdkResponseParameters | undefined
): SdkResponseParameters | undefined {
  if (next === undefined || previous === undefined) return next;
  const out: SdkResponseParameters = { ...next };
  for (const [statusCode, held] of Object.entries(previous)) {
    const kept = Object.hasOwn(next, statusCode) ? next[statusCode] : undefined;
    if (kept === undefined) {
      out[statusCode] = {};
      continue;
    }
    const dropped = Object.keys(held ?? {}).filter((name) => !Object.hasOwn(kept, name));
    if (dropped.length > 0) {
      out[statusCode] = { ...kept, ...Object.fromEntries(dropped.map((name) => [name, ''])) };
    }
  }
  return out;
}
