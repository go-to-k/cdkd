import { healedReadback } from './masked-baseline-heal.js';
import {
  noEchoLeavesOf,
  replaceAtCoordinates,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from './secret-redaction/noecho-leaves.js';
import { isOffTemplate, observedMaskedLeavesOf } from './secret-redaction/off-template-echo.js';
import {
  listPairing,
  readbackPathOf,
  secretReferenceLeaves,
  secretReferenceTest,
} from './secret-redaction/off-template-echo/pairing.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  mentionsDynamicReference,
  mentionsMask,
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
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import type { Logger } from '../types/config.js';
import type { ResourceState } from '../types/state.js';
import type { ResolverContext } from './intrinsic-function-resolver.js';

/**
 * Only `***` leaves of the previous baseline may change: to a text `properties` holds, or to an
 * empty value or a boolean only AWS sets. Never to another text or number AWS returns.
 */

/**
 * A mask in `properties` is a `NoEcho` value no resolution can supply, so such a record is left
 * alone.
 */
export function isMaskedBaselineRecaptureCandidate(record: ResourceState): boolean {
  if (record.observedBaselineRefused === true) return false;
  const observed = record.observedProperties;
  const properties = record.properties;
  if (observed === undefined) return false;
  const mayStandAtReference = referencePlaceTest(observed, properties);
  const elsewhere = (observedMaskedLeavesOf(record) ?? []).filter(
    (coordinate) => !mayStandAtReference(coordinate)
  );
  if (!holdsMaskLeaf(withoutObservedMaskedLeaves(observed, { observedMaskedLeaves: elsewhere }))) {
    return false;
  }
  if (holdsMaskLeaf(properties)) return false;
  return secretReferenceTokensOf(properties).length > 0;
}

/** Whether a coordinate can name a declared reference: AWS may reorder each list on the way. */
function referencePlaceTest(
  observed: unknown,
  properties: unknown
): (coordinate: NoEchoCoordinate) => boolean {
  const isSecretReference = secretReferenceTest();
  // Every masked leaf of a list asks about the whole list.
  const known = new Map<unknown, boolean>();
  const holdsReference = (declared: unknown): boolean => {
    let holds = known.get(declared);
    if (holds === undefined) {
      known.set(declared, (holds = secretReferenceTokensOf(declared).length > 0));
    }
    return holds;
  };
  return (coordinate) => {
    const list = coordinate.findIndex((segment) => typeof segment === 'number');
    const declared = valueAtCoordinate(
      properties,
      list < 0 ? coordinate : coordinate.slice(0, list)
    );
    if (!holdsReference(declared)) return false;
    const live = valueAtCoordinate(observed, coordinate.slice(0, Math.max(list, 0)));
    const isPaired =
      Array.isArray(live) &&
      Array.isArray(declared) &&
      listPairing(live, declared, isSecretReference) !== undefined;
    return !isPaired || !isOffTemplate(observed, properties, coordinate, isSecretReference);
  };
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
    // An old mask tells nothing about what AWS held, so it neither confirms nor refutes the read.
    if (isMaskLeaf(old)) return true;
    if (isMaskLeaf(fresh)) return typeof old === 'string' && admissible.has(old);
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

function resolvedText(text: string, secrets: RecordedSecretValues): string {
  let resolved = text;
  for (const [plaintext, expression] of secrets) {
    resolved = resolved.split(expression).join(plaintext);
  }
  return resolved;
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
    const resolved = resolvedText(text, secrets);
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
  record?: Partial<
    Pick<
      ResourceState,
      'resourceType' | 'observedMaskedLeaves' | 'derivedSecretLeaves' | 'noEchoLeaves'
    >
  >;
}): Record<string, unknown> | undefined {
  const { previous, properties, secrets, record = {} } = args;
  const readback = JSON.parse(JSON.stringify(args.readback)) as Record<string, unknown>;
  const { resourceType } = record;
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
  const scanned = redactForState(readback, {
    provenance: 'state-baseline',
    secrets: new Map(),
    source: properties,
    resourceType,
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
      resourceType,
    }),
    (text) => text
  );
  const isSecretReference = secretReferenceTest();
  const elsewhere = [
    ...(observedMaskedLeavesOf(record) ?? []).filter((coordinate) =>
      isOffTemplate(readback, properties, coordinate, isSecretReference)
    ),
    ...(record.derivedSecretLeaves ?? []),
    ...(noEchoLeavesOf(record) ?? []),
  ];
  const healed = healedReadback({
    readback,
    previous,
    certified,
    properties,
    admissible,
    plaintexts: [...secrets.keys()].filter((text) => text !== ''),
    resolvedText: (text) => resolvedText(text, secrets),
    isEachSecretCurrent:
      placed.length === secretReferenceLeaves(properties, isSecretReference).length,
    namedKeys: new Set(elsewhere.map(([key]) => String(key))),
  });
  let changed = false;
  const overlay = (old: unknown, fresh: unknown): unknown => {
    if (isMaskLeaf(old)) {
      if (fresh !== undefined && !isWhollyMasked(fresh)) {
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
  const result = overlay(previous, healed.bag) as Record<string, unknown>;
  if (!changed) return undefined;
  const adopted = healed.undeclared.filter((at) => {
    const [was, now] = [valueAtCoordinate(previous, at), valueAtCoordinate(result, at)];
    return was !== now && !isMaskLeaf(now) && (was === null || typeof was !== 'object');
  });
  if (adopted.length > 0) {
    adoptedKeys.set(result, [...new Set(adopted.map(([key]) => String(key)))]);
  }
  return result;
}

/** The properties of a re-captured baseline that differ from what the template spells. */
const adoptedKeys = new WeakMap<object, readonly string[]>();

export function warnAdopted(
  logger: Pick<Logger, 'warn'>,
  logicalId: string,
  recaptured: object
): void {
  const keys = adoptedKeys.get(recaptured);
  if (keys === undefined) return;
  logger.warn(
    safeMsg`${displaySafe(logicalId)}: the drift baseline did not record what AWS held in ${displaySafe(keys.join(', '))}, so it now holds what AWS returns. Check it, as 'cdkd drift' does not report an earlier change there.`
  );
}

/** A named place that now shows its value would be masked again at the next save. */
export function dropHealedLeaves(record: ResourceState): void {
  const left = (observedMaskedLeavesOf(record) ?? []).filter((coordinate) => {
    const now = valueAtCoordinate(record.observedProperties, coordinate);
    return now === undefined || mentionsMask(now);
  });
  if (left.length > 0) record.observedMaskedLeaves = left.map((coordinate) => [...coordinate]);
  else delete record.observedMaskedLeaves;
}

/** Whether `value` shows nothing beside masks. */
function isWhollyMasked(value: unknown): boolean {
  if (typeof value === 'string') return isMaskLeaf(value);
  if (value === null || typeof value !== 'object') return false;
  const children = Object.values(value);
  return children.length > 0 && children.every(isWhollyMasked);
}
