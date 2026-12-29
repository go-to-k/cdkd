import { isDeepStrictEqual } from 'node:util';
import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { recordLogOnlyValue } from './log-only.js';
import { isScalar, spellsScalar } from './scalar-text.js';
import { isPlainObject, isSingleDynamicReferenceToken } from './rules.js';
import {
  METHOD_RESPONSE_PATHS,
  readbackIdentityKeyFor,
  readbackKeysAt,
  responsePositionsFor,
  statusCodeKeyedListAt,
} from './identity-keys.js';
import { DYNAMIC_REFERENCE_TOKEN_SCAN } from './redact-path.js';
import { carriesSecretMask } from './mask-only.js';
import { maskWhole } from './mask-whole-value.js';
import { maskSecretMembers } from './unpaired-list-members.js';
import { readsSubFloorNoEchoRead } from './cross-stack.js';
import { nestedRowParametersByName } from './nested-row-parameters.js';
export { maskWholeValue } from './mask-whole-value.js';

export type NoEchoCoordinate = readonly (string | number)[];

export interface NoEchoPositionSources {
  readonly resourceType?: string;
  readonly resolverOrder?: boolean;
  readonly parameters: ReadonlySet<string>;
  readonly attributeIsNoEcho?: (logicalId: string, attribute: string) => boolean;
  readonly conditions?: Readonly<Record<string, boolean>>;
  /** Parameters that hold a reference: their positions hide its text too. */
  readonly hidesReferences?: ReadonlySet<string>;
  /**
   * `crossStackSourceKey`s of reads whose NoEcho value the value scan may miss (below the needle
   * floor, a number, a split piece): every leaf embedding the read is positioned (#9447).
   */
  readonly subFloorReads?: ReadonlySet<string>;
}

/** Coordinates at which `maskAtCoordinates` masks the text of a reference as well. */
const hidesReferenceAt = new WeakSet<NoEchoCoordinate>();

const SUB_VARIABLE = /\$\{([^}!][^}]*)\}/g;

function intrinsicKeyOf(node: Record<string, unknown>): string | undefined {
  return dispatchedIntrinsicKeyOf(node);
}

function conditionVerdict(sources: NoEchoPositionSources, name: unknown): boolean | undefined {
  if (typeof name !== 'string' || sources.conditions === undefined) return undefined;
  return Object.hasOwn(sources.conditions, name) ? sources.conditions[name] : undefined;
}

function getAttReadsNoEcho(argument: unknown, sources: NoEchoPositionSources): boolean {
  if (sources.attributeIsNoEcho === undefined) return false;
  let target: unknown;
  let attribute: unknown;
  if (typeof argument === 'string') {
    const dot = argument.indexOf('.');
    if (dot <= 0) return false;
    target = argument.slice(0, dot);
    attribute = argument.slice(dot + 1);
  } else if (Array.isArray(argument) && argument.length === 2) {
    [target, attribute] = argument as [unknown, unknown];
  } else {
    return false;
  }
  if (typeof target !== 'string') return false;
  if (typeof attribute !== 'string') return readsNoEchoSource(attribute, sources);
  return sources.attributeIsNoEcho(target, attribute);
}

function subStringReadsNoEcho(
  text: string,
  variables: Record<string, unknown> | undefined,
  sources: NoEchoPositionSources
): boolean {
  for (const match of text.matchAll(SUB_VARIABLE)) {
    const name = match[1]!.trim();
    if (variables !== undefined && Object.hasOwn(variables, name)) continue;
    if (sources.parameters.has(name)) return true;
    const dot = name.indexOf('.');
    if (dot > 0 && sources.attributeIsNoEcho?.(name.slice(0, dot), name.slice(dot + 1)) === true)
      return true;
    if (dot > 0 && readsSubFloorNoEchoRead({ 'Fn::GetAtt': name }, sources.subFloorReads))
      return true;
  }
  return false;
}

export function readsNoEchoSource(node: unknown, sources: NoEchoPositionSources): boolean {
  const seen = new Set<object>();
  const walk = (value: unknown): boolean => {
    if (value === null || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(walk);
    const record = value as Record<string, unknown>;
    const intrinsic = intrinsicKeyOf(record);
    if (intrinsic === 'Ref') {
      return typeof record['Ref'] === 'string' && sources.parameters.has(record['Ref']);
    }
    if (
      (intrinsic === 'Fn::GetAtt' ||
        intrinsic === 'Fn::ImportValue' ||
        intrinsic === 'Fn::GetStackOutput') &&
      readsSubFloorNoEchoRead(record, sources.subFloorReads)
    ) {
      return true;
    }
    if (intrinsic === 'Fn::GetAtt') return getAttReadsNoEcho(record['Fn::GetAtt'], sources);
    if (intrinsic === 'Fn::Sub') {
      const argument = record['Fn::Sub'];
      if (typeof argument === 'string') return subStringReadsNoEcho(argument, undefined, sources);
      if (Array.isArray(argument)) {
        const [text, variables] = argument as [unknown, unknown];
        const vars = isPlainObject(variables) ? variables : undefined;
        if (typeof text === 'string' && subStringReadsNoEcho(text, vars, sources)) return true;
        return vars !== undefined && Object.values(vars).some(walk);
      }
      return walk(argument);
    }
    if (intrinsic === 'Fn::If') {
      const argument = record['Fn::If'];
      if (Array.isArray(argument) && argument.length === 3) {
        const verdict = conditionVerdict(sources, argument[0]);
        if (verdict !== undefined) return walk(verdict ? argument[1] : argument[2]);
        return walk(argument[1]) || walk(argument[2]);
      }
      return walk(argument);
    }
    return Object.values(record).some(walk);
  };
  return walk(node);
}

function literalIndex(index: unknown): number | undefined {
  if (typeof index === 'number' && Number.isInteger(index)) return index;
  if (typeof index === 'string' && /^\d+$/.test(index)) return Number(index);
  return undefined;
}

export function noEchoCoordinatesOf(
  template: unknown,
  resolved: unknown,
  sources: NoEchoPositionSources,
  onCoordinate?: (coordinate: NoEchoCoordinate, templateNode: unknown) => void,
  embedded?: { readonly maskedAt: unknown; readonly only?: boolean }
): NoEchoCoordinate[] {
  if (embedded?.only === true && sources.attributeIsNoEcho === undefined) return [];
  const coordinates: NoEchoCoordinate[] = [];
  const hiding: NoEchoPositionSources | undefined =
    sources.hidesReferences !== undefined && sources.hidesReferences.size > 0
      ? {
          parameters: sources.hidesReferences,
          ...(sources.conditions !== undefined && { conditions: sources.conditions }),
        }
      : undefined;
  const push = (path: NoEchoCoordinate, node: unknown, isEmbedded = false): void => {
    if (embedded?.only === true && !isEmbedded) return;
    if (hiding !== undefined && readsNoEchoSource(node, hiding)) hidesReferenceAt.add(path);
    coordinates.push(path);
    onCoordinate?.(path, node);
  };
  const ancestors = new Set<object>();
  const parametersOnly: NoEchoPositionSources = {
    parameters: sources.parameters,
    ...(sources.conditions !== undefined && { conditions: sources.conditions }),
    ...(sources.subFloorReads !== undefined && { subFloorReads: sources.subFloorReads }),
  };
  const isBareDeclaredGetAtt = (node: unknown): boolean =>
    isPlainObject(node) &&
    intrinsicKeyOf(node) === 'Fn::GetAtt' &&
    getAttReadsNoEcho(node['Fn::GetAtt'], sources);
  const maskedAttribute = (node: unknown, masked: unknown): boolean =>
    carriesSecretMask(masked) && readsNoEchoSource(node, { ...sources, parameters: new Set() });
  const embedsMasked = (node: unknown, masked: unknown): boolean =>
    masked !== undefined && isWhollyMask(masked) && readsNoEchoSource(node, sources);
  const pushIfReads = (
    path: NoEchoCoordinate,
    node: unknown,
    positioned: boolean,
    masked: unknown
  ): void => {
    if (positioned) push(path, node);
    else if (embedsMasked(node, masked)) push(path, node, true);
  };
  const childOf = (masked: unknown, key: string | number): unknown =>
    masked !== null && typeof masked === 'object' && Object.hasOwn(masked, key)
      ? (masked as Record<string | number, unknown>)[key]
      : undefined;
  const walk = (
    source: unknown,
    value: unknown,
    path: (string | number)[],
    masked: unknown
  ): void => {
    if (value === undefined) return;
    if (source === null || typeof source !== 'object') return;
    if (ancestors.has(source)) return;
    ancestors.add(source);
    try {
      if (Array.isArray(source)) {
        if (!readsNoEchoSource(source, sources)) return;
        const keys = statusCodeKeyedListAt(sources.resourceType, path);
        const sameLength = Array.isArray(value) && value.length === source.length;
        if (keys.length && !(sources.resolverOrder && sameLength)) {
          const positions = responsePositionsFor(value, source);
          if (!positions) {
            push(path, source, maskedAttribute(source, masked));
            return;
          }
          positions.forEach((i, j) =>
            walk(source[j], childOf(value, i), [...path, i], childOf(masked, i))
          );
        } else if (sameLength) {
          source.forEach((item, index) =>
            walk(item, value[index], [...path, index], childOf(masked, index))
          );
        } else {
          pushIfReads(
            path,
            source,
            readsNoEchoSource(source, parametersOnly) || source.some(isBareDeclaredGetAtt),
            masked
          );
        }
        return;
      }
      const record = source as Record<string, unknown>;
      const intrinsic = intrinsicKeyOf(record);
      if (intrinsic === undefined) {
        if (!isPlainObject(value)) {
          if (readsNoEchoSource(record, parametersOnly)) push(path, source);
          return;
        }
        for (const [key, child] of Object.entries(record)) {
          if (Object.hasOwn(value, key)) {
            walk(child, value[key], [...path, key], childOf(masked, key));
          }
        }
        return;
      }
      if (intrinsic === 'Fn::If') {
        const argument = record['Fn::If'];
        if (Array.isArray(argument) && argument.length === 3) {
          const verdict = conditionVerdict(sources, argument[0]);
          if (verdict !== undefined) {
            walk(verdict ? argument[1] : argument[2], value, path, masked);
            return;
          }
          if (
            embedded?.only &&
            sources.resourceType === 'AWS::ApiGateway::Method' &&
            METHOD_RESPONSE_PATHS.some(
              (list) => isMarkedCoordinate(list, [path]) || isMarkedCoordinate(path, [list])
            )
          ) {
            for (const branch of argument.slice(1)) walk(branch, value, path, masked);
            return;
          }
          if (isBareDeclaredGetAtt(argument[1]) || isBareDeclaredGetAtt(argument[2])) {
            push(path, source);
            return;
          }
        }
      }
      if (intrinsic === 'Fn::Select') {
        const argument = record['Fn::Select'];
        if (Array.isArray(argument) && argument.length === 2 && Array.isArray(argument[1])) {
          const index = literalIndex(argument[0]);
          const list = argument[1] as unknown[];
          if (index !== undefined && index < list.length) {
            walk(list[index], value, path, masked);
            return;
          }
        }
      }
      // Position a `NoEcho` attribute only at a bare `Fn::GetAtt`, where the value arm already
      // masked, or where it read a sub-floor value: an embedding leaf may just echo a public value
      // like the region.
      if (intrinsic === 'Fn::GetAtt') {
        if (
          getAttReadsNoEcho(record['Fn::GetAtt'], sources) ||
          readsSubFloorNoEchoRead(record, sources.subFloorReads)
        ) {
          push(path, source);
        }
        return;
      }
      pushIfReads(path, source, readsNoEchoSource(record, parametersOnly), masked);
    } finally {
      ancestors.delete(source);
    }
  };
  walk(template, resolved, [], embedded?.maskedAt);
  return coordinates;
}

export function noEchoParameterNodesAt(
  templateProperties: unknown,
  shape: unknown,
  noEchoParameters: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined
): Map<string, { coordinate: NoEchoCoordinate; node: unknown }> {
  const nodes = new Map<string, { coordinate: NoEchoCoordinate; node: unknown }>();
  noEchoCoordinatesOf(
    templateProperties ?? {},
    shape,
    { parameters: noEchoParameters, ...(conditions !== undefined && { conditions }) },
    (coordinate, node) => nodes.set(canonicalJson(coordinate), { coordinate, node })
  );
  return nodes;
}

/** Print-only needles: never persist, compare or send them. */
export function recordedNoEchoValuesOf(
  templateProperties: unknown,
  record: { readonly properties?: unknown; readonly noEchoLeaves?: unknown } | undefined,
  noEchoParameterNames: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const properties = record?.properties;
  if (properties === null || typeof properties !== 'object') return bag;
  const coordinates = new Map<string, NoEchoCoordinate>();
  if (noEchoParameterNames.size > 0 && templateProperties !== undefined) {
    for (const [key, { coordinate }] of noEchoParameterNodesAt(
      templateProperties,
      properties,
      noEchoParameterNames,
      conditions
    )) {
      coordinates.set(key, coordinate);
    }
  }
  for (const coordinate of noEchoLeavesOf(record ?? {}) ?? []) {
    coordinates.set(canonicalJson(coordinate), coordinate);
  }
  const recordLeaf = (leaf: unknown): void => {
    if (typeof leaf === 'string') {
      if (leaf === SECRET_MASK || leaf.includes('{{resolve:')) return;
      recordLogOnlyValue(bag, leaf);
    } else if (typeof leaf === 'number') {
      recordLogOnlyValue(bag, String(leaf));
    }
  };
  const seen = new Set<object>();
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object') {
      recordLeaf(value);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    for (const child of Object.values(value)) walk(child);
  };
  for (const coordinate of coordinates.values()) {
    walk(valueAtCoordinate(properties, coordinate));
  }
  return bag;
}

function readAt(bag: unknown, coordinate: NoEchoCoordinate): { found: boolean; value: unknown } {
  let node: unknown = bag;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(node) || segment >= node.length) return { found: false, value: undefined };
      node = node[segment];
      continue;
    }
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) {
      return { found: false, value: undefined };
    }
    node = node[segment];
  }
  return { found: true, value: node };
}

export function valueAtCoordinate(bag: unknown, coordinate: NoEchoCoordinate): unknown {
  return readAt(bag, coordinate).value;
}

/**
 * Whether attribute `name` returns the `NoEcho` leaf. Across JSON types only at the leaf's own
 * path, or for a Number, which is sent as text: a short text equals unrelated numbers too often.
 */
export function echoesNoEchoLeaf(
  leaf: { readonly coordinate: NoEchoCoordinate; readonly value: unknown },
  name: string,
  attribute: unknown,
  numbers?: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  const { coordinate, value } = leaf;
  if (!isScalar(value) || !isScalar(attribute)) {
    if (value === undefined) return false;
    return (
      isDeepStrictEqual(value, attribute) || JSON.stringify(value) === JSON.stringify(attribute)
    );
  }
  const [own, other] = [String(value), String(attribute)];
  if (numbers?.get(own)?.has(other) === true) return true;
  if (coordinate.length === 1 && coordinate[0] === name && spellsScalar(own, attribute))
    return true;
  return own === other && (typeof value !== 'string' || typeof attribute === 'string');
}

export function isWhollyMask(value: unknown): boolean {
  if (value === SECRET_MASK) return true;
  if (Array.isArray(value)) return value.length > 0 && value.every(isWhollyMask);
  if (value !== null && typeof value === 'object') {
    const children = Object.values(value as Record<string, unknown>);
    return children.length > 0 && children.every(isWhollyMask);
  }
  return false;
}

export function isStaleNoEchoLeaf(
  recorded: unknown,
  today: unknown,
  coordinate: NoEchoCoordinate
): boolean {
  if (!isWhollyMask(valueAtCoordinate(recorded, coordinate))) return false;
  const value = valueAtCoordinate(today, coordinate);
  return value !== undefined && !carriesSecretMask(value);
}

function cloneContainer(node: unknown): unknown {
  if (Array.isArray(node)) return [...node];
  if (isPlainObject(node)) return { ...node };
  return node;
}

export function maskAtCoordinates<T>(bag: T, coordinates: readonly NoEchoCoordinate[]): T {
  if (coordinates.length === 0) return bag;
  let root: unknown = bag;
  for (const coordinate of coordinates) {
    const hides = hidesReferenceAt.has(coordinate);
    if (!readAt(root, coordinate).found) continue;
    if (coordinate.length === 0) {
      root = maskWhole(root, hides);
      continue;
    }
    root = cloneContainer(root);
    let node = root as Record<string | number, unknown>;
    for (let i = 0; i < coordinate.length - 1; i++) {
      const segment = coordinate[i]!;
      const next = cloneContainer(node[segment]);
      node[segment] = next;
      node = next as Record<string | number, unknown>;
    }
    const last = coordinate[coordinate.length - 1]!;
    node[last] = maskWhole(node[last], hides);
  }
  return root as T;
}

/** Keys are defined, not assigned, so a `__proto__` key stays a key. */
export function replaceAtCoordinates<T>(
  bag: T,
  entries: readonly { readonly coordinate: NoEchoCoordinate; readonly value: unknown }[]
): T {
  let root: unknown = bag;
  for (const { coordinate, value } of entries) {
    if (!readAt(root, coordinate).found) continue;
    if (coordinate.length === 0) {
      root = value;
      continue;
    }
    root = cloneContainer(root);
    let node = root as Record<string | number, unknown>;
    for (let i = 0; i <= coordinate.length - 1; i++) {
      const segment = coordinate[i]!;
      const next = i === coordinate.length - 1 ? value : cloneContainer(node[segment]);
      if (typeof segment === 'number') node[segment] = next;
      else
        Object.defineProperty(node, segment, {
          value: next,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      node = next as Record<string | number, unknown>;
    }
  }
  return root as T;
}

/**
 * AWS readback lists can be reordered: pair elements by identity field, never by bare index, else
 * mask the whole list.
 */
export function maskReadbackAtCoordinates(
  readback: Record<string, unknown>,
  properties: unknown,
  coordinates: readonly NoEchoCoordinate[],
  resourceType: string
): Record<string, unknown> {
  let result: Record<string, unknown> = readback;
  for (const coordinate of coordinates) {
    const target = readbackPathFor(result, properties, coordinate, resourceType);
    if (target !== undefined) result = maskAtCoordinates(result, [target]);
  }
  return result;
}

/**
 * `maskReadbackAtCoordinates` for a drift baseline: in a list whose elements cannot be paired, only
 * the members a marked position names, or the record does not spell, are masked.
 */
export function maskObservedAtCoordinates(
  readback: Record<string, unknown>,
  properties: unknown,
  coordinates: readonly NoEchoCoordinate[],
  resourceType: string
): Record<string, unknown> {
  let result = readback;
  const unpaired = new Map<string, { path: NoEchoCoordinate; declared: NoEchoCoordinate }>();
  for (const coordinate of coordinates) {
    const path = readbackPathFor(readback, properties, coordinate, resourceType);
    if (path === undefined) continue;
    const declared = coordinate.slice(0, path.length);
    if (
      path.length < coordinate.length &&
      // A position the record does not spell says nothing about which member is secret.
      readAt(properties, coordinate).found &&
      Array.isArray(valueAtCoordinate(readback, path)) &&
      Array.isArray(valueAtCoordinate(properties, declared)) &&
      statusCodeKeyedListAt(resourceType, path).length === 0
    ) {
      unpaired.set(JSON.stringify([path, declared]), { path, declared });
    } else {
      result = maskAtCoordinates(result, [path]);
    }
  }
  const within = (outer: NoEchoCoordinate, inner: NoEchoCoordinate): boolean =>
    outer.length <= inner.length && outer.every((segment, i) => segment === inner[i]);
  for (const { path, declared } of unpaired.values()) {
    const live = valueAtCoordinate(result, path);
    if (!Array.isArray(live)) continue;
    const elements = (valueAtCoordinate(properties, declared) as unknown[]).map((_, i) => [
      ...declared,
      i,
    ]);
    const masked = maskSecretMembers<NoEchoCoordinate>(live, elements, {
      nodeOf: (at) => valueAtCoordinate(properties, at),
      childOf: (at, key) => [...at, key],
      isSecret: (at) => coordinates.some((coordinate) => within(coordinate, at)),
      holdsSecret: (at) =>
        coordinates.some((coordinate) => within(coordinate, at) || within(at, coordinate)),
      isOpaque: () => false,
    });
    result = replaceAtCoordinates(result, [{ coordinate: path, value: masked }]);
  }
  return result;
}

export function readbackPathFor(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  resourceType: string
): NoEchoCoordinate | undefined {
  const path: (string | number)[] = [];
  let live: unknown = readback;
  let desired: unknown = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live)) return path.length === 0 ? undefined : path;
      const key = Array.isArray(desired)
        ? readbackIdentityKeyFor(live, desired, readbackKeysAt(resourceType, path))
        : undefined;
      const element = Array.isArray(desired) ? (desired[segment] as unknown) : undefined;
      if (key === undefined || !isPlainObject(element)) return path;
      if (
        key === 'StatusCode' &&
        (coordinate.length === path.length + 1 || coordinate[path.length + 1] === key)
      )
        return path;
      const identity = element[key];
      const index = live.findIndex((item) => isPlainObject(item) && item[key] === identity);
      if (index < 0) return path;
      path.push(index);
      live = live[index];
      desired = element;
      continue;
    }
    if (!isPlainObject(live)) return path.length === 0 ? undefined : path;
    if (!Object.hasOwn(live, segment)) return undefined;
    path.push(segment);
    live = live[segment];
    desired = isPlainObject(desired) ? desired[segment] : undefined;
  }
  return path;
}

export function canonicalCoordinates(
  coordinates: readonly NoEchoCoordinate[]
): (string | number)[][] {
  const keyed = new Map<string, (string | number)[]>();
  const hiding: NoEchoCoordinate[] = [];
  for (const coordinate of coordinates) {
    keyed.set(JSON.stringify(coordinate), [...coordinate]);
    if (hidesReferenceAt.has(coordinate)) hiding.push(coordinate);
  }
  const all = [...keyed.values()];
  const covered = (inner: readonly (string | number)[]): boolean =>
    all.some(
      (outer) => outer.length < inner.length && outer.every((segment, i) => segment === inner[i])
    );
  const kept = all.filter((coordinate) => !covered(coordinate));
  for (const coordinate of kept) {
    if (hiding.some((inner) => coordinate.every((segment, i) => segment === inner[i]))) {
      hidesReferenceAt.add(coordinate);
    }
  }
  return kept.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export function noEchoLeavesOf(record: { noEchoLeaves?: unknown }): NoEchoCoordinate[] | undefined {
  const field = record.noEchoLeaves;
  if (!Array.isArray(field)) return undefined;
  const out: NoEchoCoordinate[] = [];
  for (const entry of field) {
    if (!Array.isArray(entry)) return undefined;
    if (
      !entry.every((s) => typeof s === 'string' || (typeof s === 'number' && Number.isInteger(s)))
    )
      return undefined;
    out.push(entry as (string | number)[]);
  }
  return out;
}

export function isMarkedCoordinate(
  coordinate: NoEchoCoordinate,
  marked: readonly NoEchoCoordinate[]
): boolean {
  return marked.some(
    (outer) =>
      outer.length <= coordinate.length && outer.every((segment, i) => segment === coordinate[i])
  );
}

export function witnessNormalize(
  stored: unknown,
  today: unknown,
  v11: unknown
): { current: unknown; confirmed: NoEchoCoordinate[]; differing: NoEchoCoordinate[] } {
  const confirmed: NoEchoCoordinate[] = [];
  const differing: NoEchoCoordinate[] = [];
  const walk = (s: unknown, t: unknown, v: unknown, path: (string | number)[]): unknown => {
    const shapeMoved =
      v !== SECRET_MASK &&
      containsMask(v) &&
      (Array.isArray(v)
        ? !Array.isArray(s) || s.length !== v.length
        : isPlainObject(v)
          ? !isPlainObject(s)
          : false);
    if (shapeMoved) {
      if (s === undefined || containsMask(s)) return s;
      if (jsonEqual(s, t)) {
        confirmed.push(path);
        return v;
      }
      differing.push(path);
      return s;
    }
    if (v === SECRET_MASK) {
      if (s === undefined || containsMask(s)) return s;
      if (jsonEqual(s, t)) {
        confirmed.push(path);
        return v;
      }
      differing.push(path);
      return s;
    }
    if (Array.isArray(v) && Array.isArray(s)) {
      if (s.length !== v.length) return s;
      const tt = Array.isArray(t) ? t : [];
      let changed = false;
      const out = s.map((item, i) => {
        const next = walk(item, tt[i], v[i], [...path, i]);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : s;
    }
    if (isPlainObject(v) && isPlainObject(s)) {
      const tt = isPlainObject(t) ? t : {};
      let out: Record<string, unknown> | undefined;
      for (const key of Object.keys(v)) {
        if (!Object.hasOwn(s, key)) continue;
        const next = walk(s[key], tt[key], v[key], [...path, key]);
        if (next !== s[key]) {
          out ??= { ...s };
          out[key] = next;
        }
      }
      return out ?? s;
    }
    return s;
  };
  const current = walk(stored, today, v11, []);
  return { current, confirmed, differing };
}

export function containsMask(value: unknown): boolean {
  if (value === SECRET_MASK) return true;
  if (Array.isArray(value)) return value.some(containsMask);
  if (isPlainObject(value)) return Object.values(value).some(containsMask);
  return false;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(node).sort())
      sorted[key] = (node as Record<string, unknown>)[key];
    return sorted;
  });
}

export const PREVIOUS_NOECHO_VALUE = '(previous NoEcho value)';

export function noEchoParametersReadBy(node: unknown, sources: NoEchoPositionSources): string[] {
  return [...sources.parameters].filter((name) =>
    readsNoEchoSource(node, {
      parameters: new Set([name]),
      ...(sources.conditions !== undefined && { conditions: sources.conditions }),
    })
  );
}

export function noEchoComparison(options: {
  sources: NoEchoPositionSources;
  values: Readonly<Record<string, unknown>>;
  minNeedleLength: number;
  publicTokens?: ReadonlySet<string>;
}): (input: {
  resourceType?: string;
  templateProperties: Record<string, unknown>;
  desired: Record<string, unknown>;
  current: Record<string, unknown>;
}) =>
  | {
      desired: Record<string, unknown>;
      current: Record<string, unknown>;
      /** Top-level keys whose mask hides a sub-floor read: equal masks prove nothing (#9447). */
      rechecked?: readonly string[];
    }
  | undefined {
  const { sources, values, minNeedleLength, publicTokens } = options;
  return ({ templateProperties, desired, current, resourceType }) => {
    const coordinatesOfParameters: NoEchoCoordinate[] = [];
    const rechecked = new Set<string>();
    const subFloorOnly: NoEchoPositionSources | undefined =
      sources.subFloorReads !== undefined && sources.subFloorReads.size > 0
        ? {
            parameters: new Set(),
            subFloorReads: sources.subFloorReads,
            ...(sources.conditions !== undefined && { conditions: sources.conditions }),
          }
        : undefined;
    const { subFloorReads: _reads, ...withoutReads } = sources;
    const parametersOnly: NoEchoPositionSources = {
      ...withoutReads,
      attributeIsNoEcho: () => false,
    };
    const coordinates = noEchoCoordinatesOf(
      templateProperties,
      desired,
      resourceType ? { ...sources, resourceType, resolverOrder: true } : sources,
      (coordinate, node) => {
        if (readsNoEchoSource(node, parametersOnly)) coordinatesOfParameters.push(coordinate);
        if (
          subFloorOnly !== undefined &&
          typeof coordinate[0] === 'string' &&
          readsNoEchoSource(node, subFloorOnly)
        ) {
          rechecked.add(coordinate[0]);
        }
      }
    );
    const needles: string[] = [];
    for (const name of noEchoParametersReadBy(templateProperties, sources)) {
      const value = values[name];
      const leaves = Array.isArray(value) ? value : [value];
      for (const leaf of leaves) {
        if (
          typeof leaf === 'string' &&
          leaf.length >= minNeedleLength &&
          !isSingleDynamicReferenceToken(leaf)
        ) {
          needles.push(leaf);
        }
      }
    }
    if (coordinates.length === 0 && needles.length === 0) return undefined;
    let masked = maskAtCoordinates(desired, coordinates);
    // `maskAtCoordinates` keeps the text of a reference, and that of a NoEcho parameter is hidden.
    const texts = coordinatesOfParameters.flatMap((coordinate) => {
      const value = valueAtCoordinate(masked, coordinate);
      const hidden = maskReferenceTexts(value);
      return hidden === value ? [] : [{ coordinate, value: hidden }];
    });
    if (texts.length > 0) masked = replaceAtCoordinates(masked, texts);
    if (needles.length > 0) {
      const walk = (node: unknown): unknown => {
        if (typeof node === 'string') {
          if (node === SECRET_MASK) return node;
          const outside = node.replace(DYNAMIC_REFERENCE_TOKEN_SCAN, '');
          return needles.some(
            (needle) =>
              node === needle || (publicTokens?.has(needle) !== true && outside.includes(needle))
          )
            ? SECRET_MASK
            : node;
        }
        if (Array.isArray(node)) {
          const out = node.map(walk);
          return out.some((item, i) => item !== node[i]) ? out : node;
        }
        if (isPlainObject(node)) {
          let out: Record<string, unknown> | undefined;
          for (const [key, child] of Object.entries(node)) {
            const next = walk(child);
            if (next !== child) {
              out ??= { ...node };
              out[key] = next;
            }
          }
          return out ?? node;
        }
        return node;
      };
      masked = walk(masked) as Record<string, unknown>;
    }
    // Run on records with `noEchoLeaves` too: they can hold plaintext where a parameter became
    // `NoEcho` since the write.
    const witnessed = witnessNormalize(current, desired, masked);
    const shown = maskAtCoordinatesWith(
      witnessed.current as Record<string, unknown>,
      witnessed.differing,
      PREVIOUS_NOECHO_VALUE
    );
    return {
      desired: masked,
      current: shown,
      ...(rechecked.size > 0 && { rechecked: [...rechecked] }),
    };
  };
}

/**
 * `recorded` with the mask in place of each text of `held` at `coordinates`: an earlier cdkd sent
 * and recorded the text of a reference where this one sends what it stands for.
 */
export function maskHeldTexts<T>(
  recorded: T,
  coordinates: readonly NoEchoCoordinate[],
  held: ReadonlyMap<string, unknown>
): T {
  if (held.size === 0) return recorded;
  const texts = JSON.stringify([...held.values()]);
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const isHeld =
        isSingleDynamicReferenceToken(value) && texts.includes(JSON.stringify(value).slice(1, -1));
      return isHeld ? SECRET_MASK : value;
    }
    if (!Array.isArray(value)) return value;
    const out = value.map(walk);
    return out.some((item, i) => item !== value[i]) ? out : value;
  };
  const entries = coordinates.flatMap((coordinate) => {
    const value = valueAtCoordinate(recorded, coordinate);
    const masked = walk(value);
    return masked === value ? [] : [{ coordinate, value: masked }];
  });
  return entries.length === 0 ? recorded : replaceAtCoordinates(recorded, entries);
}

/** The mask in place of every string that holds a `{{resolve:...}}` reference. */
export function maskReferenceTexts(value: unknown): unknown {
  if (typeof value === 'string') return value.includes('{{resolve:') ? SECRET_MASK : value;
  if (Array.isArray(value)) {
    const out = value.map(maskReferenceTexts);
    return out.some((item, i) => item !== value[i]) ? out : value;
  }
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => [key, maskReferenceTexts(item)]);
  return entries.some(([key, item]) => item !== value[key as string])
    ? Object.fromEntries(entries)
    : value;
}

function maskAtCoordinatesWith<T>(
  bag: T,
  coordinates: readonly NoEchoCoordinate[],
  replacement: string
): T {
  let root: unknown = bag;
  for (const coordinate of coordinates) {
    if (coordinate.length === 0 || !readAt(root, coordinate).found) continue;
    root = cloneContainer(root);
    let node = root as Record<string | number, unknown>;
    for (let i = 0; i < coordinate.length - 1; i++) {
      const segment = coordinate[i]!;
      const next = cloneContainer(node[segment]);
      node[segment] = next;
      node = next as Record<string | number, unknown>;
    }
    node[coordinate[coordinate.length - 1]!] = replacement;
  }
  return root as T;
}

export function maskedLeafCoordinatesOf(bag: unknown): NoEchoCoordinate[] {
  const coordinates: NoEchoCoordinate[] = [];
  const ancestors = new Set<object>();
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (node === SECRET_MASK) {
      coordinates.push(path);
      return;
    }
    if (node === null || typeof node !== 'object' || ancestors.has(node)) return;
    ancestors.add(node);
    if (Array.isArray(node)) node.forEach((item, index) => walk(item, [...path, index]));
    else for (const [key, child] of Object.entries(node)) walk(child, [...path, key]);
    ancestors.delete(node);
  };
  walk(bag, []);
  return coordinates;
}

const passedNoEchoParameters = new WeakMap<object, ReadonlySet<string>>();

/**
 * The child declares these parameters plain, so this record is how it knows to mask values too
 * short to be needles.
 */
export function recordPassedNoEchoParameters(
  bag: object,
  parameters: unknown,
  sources: NoEchoPositionSources | undefined
): void {
  const names = new Set<string>();
  if (sources !== undefined) {
    for (const [name, value] of Object.entries(
      nestedRowParametersByName(parameters, sources.conditions) ?? {}
    )) {
      if (readsNoEchoSource(value, sources)) names.add(name);
    }
  }
  if (names.size > 0) passedNoEchoParameters.set(bag, names);
  else passedNoEchoParameters.delete(bag);
}

export function passedNoEchoParametersOf(bag: object | undefined): ReadonlySet<string> | undefined {
  return bag === undefined ? undefined : passedNoEchoParameters.get(bag);
}
