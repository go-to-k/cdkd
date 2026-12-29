import { isPlainObject } from './rules.js';
import { listKeysOf } from './identity-keys.js';
import { isWhollyMask, maskAtCoordinates, replaceAtCoordinates } from './noecho-leaves.js';
import { mentionsMask } from './recorded-secrecy.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import {
  corroborates,
  listPairing,
  plaintextFor,
  secretReferenceLeaves,
  secretReferenceTest,
  type OffTemplateEchoRecord,
} from './off-template-echo.js';

export function withStoredReferencePositionsMasked<R extends OffTemplateEchoRecord>(record: R): R {
  const observed = record.observedProperties;
  const properties = record.properties;
  if (observed === undefined || properties === undefined) return record;
  const next = storedReferenceLeavesPutBack(
    observed,
    properties,
    listKeysOf(record.resourceType as string | undefined)
  );
  return next === observed ? record : { ...record, observedProperties: next };
}

export function storedReferenceLeavesPutBack(
  observed: Record<string, unknown>,
  properties: Record<string, unknown>,
  listKeys: readonly string[] = []
): Record<string, unknown> {
  const isSecretReference = secretReferenceTest();
  const restore: Array<{ coordinate: (string | number)[]; value: unknown }> = [];
  const mask: (string | number)[][] = [];
  for (const { coordinate, text } of secretReferenceLeaves(properties, isSecretReference)) {
    const tokens = dynamicReferenceTokens(text).filter((token) => isSecretReference(token));
    const settled = (leaf: string): boolean =>
      leaf === text ||
      isWhollyMask(leaf) ||
      (!mentionsMask(leaf) && tokens.every((token) => leaf.includes(token)));
    const walk = (
      live: unknown,
      recorded: unknown,
      depth: number,
      path: (string | number)[],
      ambiguous: boolean
    ): void => {
      if (live === undefined || live === null) return;
      if (depth === coordinate.length) {
        if (typeof live === 'string') {
          if (settled(live)) return;
          if (
            !ambiguous &&
            !mentionsMask(live) &&
            dynamicReferenceTokens(live).length === 0 &&
            plaintextFor(text, live) !== undefined
          ) {
            restore.push({ coordinate: path, value: text });
            return;
          }
        }
        mask.push(path);
        return;
      }
      const segment = coordinate[depth]!;
      if (typeof segment === 'string') {
        // A string where the record holds an object can be the secret itself, so mask it unless
        // settled; an object lacking the key holds no copy.
        if (typeof live === 'string') {
          if (!settled(live)) mask.push(path);
          return;
        }
        if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return;
        walk(
          live[segment],
          isPlainObject(recorded) ? recorded[segment] : undefined,
          depth + 1,
          [...path, segment],
          ambiguous
        );
        return;
      }
      if (!Array.isArray(live) || !Array.isArray(recorded)) return;
      const element = recorded[segment];
      const pairing = listPairing(live, recorded, isSecretReference, listKeys);
      const paired = pairing?.(segment);
      if (paired !== undefined) {
        walk(live[paired], element, depth + 1, [...path, paired], ambiguous);
        return;
      }
      const claimed = new Set(
        pairing === undefined
          ? []
          : recorded.flatMap((_, j) => {
              const index = j === segment ? undefined : pairing(j);
              return index === undefined ? [] : [index];
            })
      );
      const corroborating = live.flatMap((item, i) =>
        !claimed.has(i) && corroborates(item, element, isSecretReference) ? [i] : []
      );
      // A recorded element holding the mask corroborates anything, so a sole match proves no
      // pairing.
      const maskedElement = holdsMaskText(element);
      if (corroborating.length === 1 && !maskedElement) {
        const only = corroborating[0]!;
        walk(live[only], element, depth + 1, [...path, only], ambiguous);
        return;
      }
      const pool =
        corroborating.length > 0 && !maskedElement
          ? corroborating
          : live.flatMap((_, i) => (claimed.has(i) ? [] : [i]));
      for (const i of pool) walk(live[i], element, depth + 1, [...path, i], true);
    };
    walk(observed, properties, 0, [], false);
  }
  if (restore.length === 0 && mask.length === 0) return observed;
  return maskAtCoordinates(replaceAtCoordinates(observed, restore), mask);
}

function holdsMaskText(node: unknown): boolean {
  if (typeof node === 'string') return mentionsMask(node);
  if (Array.isArray(node)) return node.some(holdsMaskText);
  if (isPlainObject(node)) return Object.values(node).some(holdsMaskText);
  return false;
}
