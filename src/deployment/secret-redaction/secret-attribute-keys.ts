import { MIN_NEEDLE_LENGTH, isPlainObject } from './rules.js';
import type { RecordedSecretValues } from './pairs.js';
import { mentionsMask } from './recorded-secrecy.js';
import { splitGetAttStringForm } from './cross-stack.js';
import { noEchoLeavesOf, valueAtCoordinate } from './noecho-leaves.js';

/**
 * Drop a secret-bearing attribute key, never rewrite it: rewritten keys can collide. Keep it if a
 * template Fn::GetAtt spells it or could read any key.
 */

export function isCustomResourceType(resourceType: unknown): boolean {
  return (
    typeof resourceType === 'string' &&
    (resourceType === 'AWS::CloudFormation::CustomResource' || resourceType.startsWith('Custom::'))
  );
}

const readsByTemplate = new WeakMap<object, Map<string, Set<string> | 'any'>>();

export function templateGetAttNamesOf(template: object, logicalId: string): Set<string> | 'any' {
  let reads = readsByTemplate.get(template);
  if (reads === undefined) {
    reads = templateGetAttReadsOf(template);
    readsByTemplate.set(template, reads);
  }
  return reads.get(logicalId) ?? new Set();
}

function templateGetAttReadsOf(template: unknown): Map<string, Set<string> | 'any'> {
  const reads = new Map<string, Set<string> | 'any'>();
  const seen = new Set<object>();
  const add = (id: string, attribute: unknown): void => {
    const current = reads.get(id);
    if (current === 'any') return;
    if (typeof attribute !== 'string') {
      reads.set(id, 'any');
      return;
    }
    if (current === undefined) reads.set(id, new Set([attribute]));
    else current.add(attribute);
  };
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, inner] of Object.entries(node)) {
      if (key === 'Fn::GetAtt') {
        if (Array.isArray(inner) && typeof inner[0] === 'string') add(inner[0], inner[1]);
        else if (typeof inner === 'string') {
          const split = splitGetAttStringForm(inner);
          if (split) add(split.logicalId, split.attributeName);
        }
      } else if (key === 'Fn::Sub') {
        const text = Array.isArray(inner) ? inner[0] : inner;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
            const split = splitGetAttStringForm(match[1] ?? '');
            if (split) add(split.logicalId, split.attributeName);
          }
        }
      }
      walk(inner);
    }
  };
  walk(template);
  return reads;
}

export function withSecretAttributeKeysDropped<
  R extends {
    resourceType?: unknown;
    physicalId?: unknown;
    attributes?: Record<string, unknown>;
    noEchoAttributeNames?: unknown;
    noEchoLeaves?: unknown;
  },
>(
  record: R,
  raw: { attributes?: Record<string, unknown>; properties?: Record<string, unknown> },
  secrets: RecordedSecretValues | undefined,
  getAttNames: Set<string> | 'any' | undefined,
  publicTokens?: ReadonlySet<string>
): R {
  const attributes = record.attributes;
  if (!isCustomResourceType(record.resourceType) || !isPlainObject(attributes)) return record;
  if (getAttNames === undefined || getAttNames === 'any') return record;
  const physicalId = typeof record.physicalId === 'string' ? record.physicalId : '';
  const needles = new Set<string>();
  const exact = new Set<string>();
  const learn = (value: unknown): void => {
    if (typeof value !== 'string' || value === '' || mentionsMask(value)) return;
    if (publicTokens?.has(value) === true) return;
    if (value.length < MIN_NEEDLE_LENGTH || physicalId.includes(value)) exact.add(value);
    else needles.add(value);
  };
  for (const plaintext of secrets?.keys() ?? []) learn(plaintext);
  for (const coordinate of noEchoLeavesOf(record) ?? []) {
    learn(valueAtCoordinate(raw.properties, coordinate));
  }
  const declared = record.noEchoAttributeNames;
  if (Array.isArray(declared) && isPlainObject(raw.attributes)) {
    for (const name of declared) {
      if (typeof name === 'string' && Object.hasOwn(raw.attributes, name)) {
        learn(raw.attributes[name]);
      }
    }
  }
  if (needles.size === 0 && exact.size === 0) return record;
  const scanned = [...needles];
  const dropped = Object.keys(attributes).filter(
    (key) =>
      !getAttNames.has(key) && (exact.has(key) || scanned.some((needle) => key.includes(needle)))
  );
  if (dropped.length === 0) return record;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!dropped.includes(key)) {
      Object.defineProperty(kept, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const next = { ...record, attributes: kept };
  if (Array.isArray(declared)) {
    const names = declared.filter((name) => !dropped.includes(name as string));
    if (names.length > 0) next.noEchoAttributeNames = names;
    else delete next.noEchoAttributeNames;
  }
  return next;
}
