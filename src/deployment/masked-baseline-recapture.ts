import { replaceAtCoordinates, valueAtCoordinate } from './secret-redaction/noecho-leaves.js';
import {
  readbackPathOf,
  secretReferenceLeaves,
  secretReferenceTest,
} from './secret-redaction/off-template-echo/pairing.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  mentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import { isDeepStrictEqual } from 'node:util';
import {
  dynamicReferenceTokens,
  keepRecordedLiteralLeaves,
  mergeResolvedPairs,
  redactForState,
  spanNamesResolvableService,
  wholeStringLeavesOf,
  withoutObservedMaskedLeaves,
  type RecordedSecretValues,
} from './secret-redaction.js';
import type { ResourceState } from '../types/state.js';
import type { ResolverContext } from './intrinsic-function-resolver.js';

/**
 * Only `***` leaves of the previous baseline may change, and only to strings `properties` already
 * holds, never to AWS-returned values.
 */

/**
 * A mask in `properties` is a `NoEcho` value no resolution can supply, so such a record is left
 * alone.
 */
export function isMaskedBaselineRecaptureCandidate(record: ResourceState): boolean {
  if (record.observedBaselineRefused === true) return false;
  const observed = record.observedProperties;
  if (observed === undefined || !holdsMaskLeaf(withoutObservedMaskedLeaves(observed, record))) {
    return false;
  }
  const properties = record.properties;
  if (holdsMaskLeaf(properties)) return false;
  return secretReferenceTokensOf(properties).length > 0;
}

/**
 * Only services cdkd resolves: others record no pair and would print an unsupported-service
 * warning on every deploy.
 */
export function secretReferenceTokensOf(bag: unknown): string[] {
  const tokens = new Set<string>();
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (!mentionsDynamicReference(node)) return;
      for (const token of dynamicReferenceTokens(node)) {
        if (spanNamesResolvableService(token)) tokens.add(token);
      }
      return;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const child of Array.isArray(node) ? node : Object.values(node)) walk(child);
  };
  walk(bag);
  return [...tokens];
}

/**
 * All or nothing: the map is keyed by plaintext, so two references sharing one would certify the
 * wrong expression.
 */
export async function resolveRecordSecrets(
  properties: Record<string, unknown>,
  resolveToken: (token: string, secrets: RecordedSecretValues) => Promise<unknown>
): Promise<RecordedSecretValues | undefined> {
  const secrets: RecordedSecretValues = new Map();
  for (const token of secretReferenceTokensOf(properties)) {
    const own: RecordedSecretValues = new Map();
    try {
      await resolveToken(token, own);
    } catch {
      return undefined;
    }
    for (const [plaintext, expression] of own) {
      const earlier = secrets.get(plaintext);
      if (earlier !== undefined && earlier !== expression) return undefined;
      secrets.set(plaintext, expression);
    }
    mergeResolvedPairs(own, secrets);
  }
  return secrets;
}

export function persistedTokenResolverContext(
  secrets: RecordedSecretValues,
  producerRegions: readonly string[]
): ResolverContext {
  return {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: secrets,
    ...(producerRegions.length > 0 && { producerRegions }),
  };
}

function reproducesBaseline(
  ordinary: unknown,
  previous: unknown,
  admissible: ReadonlySet<string>
): boolean {
  const walk = (fresh: unknown, old: unknown): boolean => {
    if (isMaskLeaf(fresh)) {
      return isMaskLeaf(old) || (typeof old === 'string' && admissible.has(old));
    }
    if (Array.isArray(fresh)) {
      return (
        Array.isArray(old) && old.length === fresh.length && fresh.every((v, i) => walk(v, old[i]))
      );
    }
    if (fresh !== null && typeof fresh === 'object') {
      if (old === null || typeof old !== 'object' || Array.isArray(old)) return false;
      const freshKeys = Object.keys(fresh);
      const oldBag = old as Record<string, unknown>;
      return (
        freshKeys.length === Object.keys(oldBag).length &&
        freshKeys.every(
          (key) =>
            Object.hasOwn(oldBag, key) && walk((fresh as Record<string, unknown>)[key], oldBag[key])
        )
      );
    }
    return isDeepStrictEqual(fresh, old);
  };
  return walk(JSON.parse(JSON.stringify(ordinary)), JSON.parse(JSON.stringify(previous)));
}

/** Where AWS returned exactly what a recorded text resolves to: no walk places a short value. */
function resolvedTextsIn(
  readback: Record<string, unknown>,
  properties: Record<string, unknown>,
  secrets: RecordedSecretValues
): { coordinate: (string | number)[]; text: string }[] {
  const isSecretReference = secretReferenceTest();
  return secretReferenceLeaves(properties, isSecretReference).flatMap(({ coordinate, text }) => {
    const at = readbackPathOf(readback, properties, coordinate, isSecretReference);
    if (at === undefined) return [];
    let resolved = text;
    for (const [plaintext, expression] of secrets) {
      resolved = resolved.split(expression).join(plaintext);
    }
    return resolved !== text && valueAtCoordinate(readback, at) === resolved
      ? [{ coordinate: at, text }]
      : [];
  });
}

export function recaptureMaskedBaseline(args: {
  previous: Record<string, unknown>;
  readback: Record<string, unknown>;
  properties: Record<string, unknown>;
  secrets: RecordedSecretValues;
}): Record<string, unknown> | undefined {
  const { previous, readback, properties, secrets } = args;
  const admissible = new Set<string>(secretReferenceTokensOf(properties));
  for (const leaf of wholeStringLeavesOf(properties)) {
    if (mentionsDynamicReference(leaf)) admissible.add(leaf);
  }
  const placed = resolvedTextsIn(readback, properties, secrets);
  const withPlaced = (bag: unknown, valueOf: (text: string) => string): Record<string, unknown> =>
    replaceAtCoordinates(
      bag as Record<string, unknown>,
      placed.map(({ coordinate, text }) => ({ coordinate, value: valueOf(text) }))
    );
  // No type here or below: this must repeat the all-`***` lists an untyped capture stored.
  const scanned = redactForState(readback, {
    provenance: 'state-baseline',
    secrets: new Map(),
    source: properties,
    resourceType: undefined,
  });
  const hidden = (bag: unknown): unknown => withPlaced(bag, () => SECRET_MASK);
  const ordinary = keepRecordedLiteralLeaves(readback, scanned, properties);
  if (
    !reproducesBaseline(hidden(ordinary), previous, admissible) &&
    (ordinary === scanned || !reproducesBaseline(hidden(scanned), previous, admissible))
  ) {
    return undefined;
  }
  const certified = withPlaced(
    redactForState(readback, {
      provenance: 'state-baseline',
      secrets: secrets,
      source: properties,
      resourceType: undefined,
    }),
    (text) => text
  );
  let changed = false;
  const overlay = (old: unknown, fresh: unknown): unknown => {
    if (isMaskLeaf(old)) {
      if (typeof fresh === 'string' && !isMaskLeaf(fresh) && admissible.has(fresh)) {
        changed = true;
        return fresh;
      }
      return old;
    }
    if (Array.isArray(old)) {
      if (!Array.isArray(fresh) || fresh.length !== old.length) return old;
      let differs = false;
      const out = old.map((item, i) => {
        const next = overlay(item, fresh[i]);
        if (next !== item) differs = true;
        return next;
      });
      return differs ? out : old;
    }
    if (old !== null && typeof old === 'object') {
      if (fresh === null || typeof fresh !== 'object' || Array.isArray(fresh)) return old;
      const freshBag = fresh as Record<string, unknown>;
      let differs = false;
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, value] of Object.entries(old as Record<string, unknown>)) {
        const next = Object.hasOwn(freshBag, key) ? overlay(value, freshBag[key]) : value;
        if (next !== value) differs = true;
        out[key] = next;
      }
      return differs ? { ...out } : old;
    }
    return old;
  };
  const result = overlay(previous, certified) as Record<string, unknown>;
  return changed ? result : undefined;
}
