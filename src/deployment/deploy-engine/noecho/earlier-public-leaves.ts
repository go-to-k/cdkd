import type { ResourceState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { isMaskLeaf, holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { literalSplitDelimitersOf } from '../../secret-redaction/log-only.js';
import {
  noEchoLeavesOf,
  readsNoEchoSource,
  valueAtCoordinate,
  type NoEchoCoordinate,
  type NoEchoPositionSources,
} from '../../secret-redaction.js';
import { isWrittenFromDeployedTemplate } from '../../masked-property-fingerprints.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import type { NoEchoDeps } from '../noecho.js';

/** Each value of the named parameters as sent, its list joins and its literal `Fn::Split` pieces. */
export function noEchoParameterTextsOf(
  template: CloudFormationTemplate,
  values: Readonly<Record<string, unknown>>,
  names: ReadonlySet<string>
): Set<string> {
  const texts = new Set<string>();
  const delimiters = literalSplitDelimitersOf(template, names);
  const add = (leaf: unknown): void => {
    if (typeof leaf !== 'string' && typeof leaf !== 'number' && typeof leaf !== 'boolean') return;
    const text = String(leaf);
    texts.add(text);
    for (const delimiter of delimiters) {
      if (delimiter !== '' && text.includes(delimiter))
        for (const p of text.split(delimiter)) texts.add(p);
    }
  };
  for (const name of names) {
    if (!Object.hasOwn(values, name)) continue;
    const value = values[name];
    if (Array.isArray(value)) {
      for (const element of value) add(element);
      add(value.map((element: unknown) => String(element)).join(','));
    } else add(value);
  }
  return texts;
}

export interface EarlierGenerationEvidence {
  needles: string[];
  resolved: unknown;
}

/** `undefined` masks every position: only a bag its own deploy positioned (`[]`) may keep a leaf. */
export function earlierGenerationEvidence(
  deps: Pick<
    NoEchoDeps,
    'perResourceSecrets' | 'perResourceResolvedType' | 'noEchoValueTexts' | 'attemptedPropertiesOf'
  >,
  logicalId: string,
  record: ResourceState
): EarlierGenerationEvidence | undefined {
  if (noEchoLeavesOf(record)?.length !== 0) return undefined;
  if (isWrittenFromDeployedTemplate(record.properties)) return undefined;
  if (deps.perResourceResolvedType().get(logicalId) !== record.resourceType) return undefined;
  const own = deps.perResourceSecrets().get(logicalId);
  const stack = deps.noEchoValueTexts?.();
  const resolved = deps.attemptedPropertiesOf?.(logicalId);
  if (own === undefined || stack === undefined || resolved === undefined) return undefined;
  const needles = new Set<string>();
  for (const text of [...stack, ...own.keys()]) {
    if (typeof text !== 'string' || text === '' || isMaskLeaf(text)) continue;
    needles.add(text);
    // A JSON document stored as one string holds the value escaped.
    needles.add(JSON.stringify(text).slice(1, -1));
  }
  return { needles: [...needles], resolved };
}

/** A template node read by anything but a plain NoEcho parameter keeps its position masked. */
export function readsBeyondPlainParameters(node: unknown, sources: NoEchoPositionSources): boolean {
  const held = sources.hidesReferences ?? new Set<string>();
  const conditions = sources.conditions !== undefined && { conditions: sources.conditions };
  return (
    readsNoEchoSource(node, { ...sources, parameters: new Set() }) ||
    (held.size > 0 && readsNoEchoSource(node, { parameters: held, ...conditions }))
  );
}

export function withoutEarlierPublicLeaves(
  record: ResourceState,
  positions: readonly NoEchoCoordinate[],
  sticky: readonly NoEchoCoordinate[],
  evidence: EarlierGenerationEvidence,
  persisted: unknown
): NoEchoCoordinate[] {
  const related = (a: NoEchoCoordinate, b: NoEchoCoordinate): boolean => {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (String(a[i]) !== String(b[i])) return false;
    return true;
  };
  const observed = record.observedProperties;
  return positions.filter((coordinate) => {
    if (sticky.some((other) => related(other, coordinate))) return true;
    if (persisted !== undefined && holdsMaskLeaf(valueAtCoordinate(persisted, coordinate))) {
      return true;
    }
    const resolved = valueAtCoordinate(evidence.resolved, coordinate);
    if (secretAt(record.properties, coordinate, resolved, evidence.needles)) return true;
    if (observed === undefined) return false;
    const top = coordinate[0];
    if (valueAtCoordinate(observed, coordinate) === undefined) {
      return observed !== null && typeof observed === 'object' && Object.hasOwn(observed, top!);
    }
    return secretAt(observed, coordinate, resolved, evidence.needles);
  });
}

function secretAt(
  bag: unknown,
  coordinate: NoEchoCoordinate,
  resolved: unknown,
  needles: readonly string[]
): boolean {
  const value = valueAtCoordinate(bag, coordinate);
  if (value === undefined || holdsMaskLeaf(value)) return true;
  if (keyOrderFreeJson(value) === keyOrderFreeJson(resolved)) return true;
  const texts = scalarTextsOf(value);
  if (texts.length === 0) return true;
  return texts.some((text) =>
    needles.some((needle) => text.includes(needle) || needle.includes(text))
  );
}

/** Scalars and keys as text: a secret JSON would escape is still found. */
function scalarTextsOf(value: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') {
      texts.push(String(node));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node)) texts.push(...Object.keys(node));
    for (const child of Array.isArray(node) ? node : Object.values(node)) walk(child);
  };
  walk(value);
  return texts;
}
