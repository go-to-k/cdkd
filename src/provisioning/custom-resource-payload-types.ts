/**
 * CloudFormation sends literal numbers/booleans as strings at any depth; Fn::GetAtt values keep
 * their type, except custom/nested-stack scalars.
 */

/** Segment array, not a dotted string: a dotted key is legal in a property bag. */
export type PayloadCoordinate = readonly (string | number)[];

export interface PayloadTypingSources {
  readonly conditions?: Readonly<Record<string, boolean>> | undefined;
  readonly resourceTypeOf: (logicalId: string) => string | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function intrinsicKeyOf(node: Record<string, unknown>): string | undefined {
  const keys = Object.keys(node);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  return key === 'Ref' || key.startsWith('Fn::') ? key : undefined;
}

function literalIndex(index: unknown): number | undefined {
  if (typeof index === 'number' && Number.isInteger(index)) return index;
  if (typeof index === 'string' && /^\d+$/.test(index)) return Number(index);
  return undefined;
}

function isNoValue(node: unknown): boolean {
  return isPlainObject(node) && intrinsicKeyOf(node) === 'Ref' && node['Ref'] === 'AWS::NoValue';
}

function servesScalarAttributesAsStrings(resourceType: string | undefined): boolean {
  return (
    resourceType !== undefined &&
    (resourceType.startsWith('Custom::') ||
      resourceType === 'AWS::CloudFormation::CustomResource' ||
      resourceType === 'AWS::CloudFormation::Stack')
  );
}

function getAttTarget(argument: unknown): string | undefined {
  if (typeof argument === 'string') {
    const dot = argument.indexOf('.');
    return dot > 0 ? argument.slice(0, dot) : undefined;
  }
  if (Array.isArray(argument) && typeof argument[0] === 'string') return argument[0];
  return undefined;
}

function holdsNonString(value: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(holdsNonString);
  if (isPlainObject(value)) return Object.values(value).some(holdsNonString);
  return false;
}

export function typedPayloadLeavesOf(
  template: unknown,
  resolved: unknown,
  sources: PayloadTypingSources
): PayloadCoordinate[] {
  const coordinates: PayloadCoordinate[] = [];
  const ancestors = new Set<object>();
  const push = (path: (string | number)[], value: unknown): void => {
    if (holdsNonString(value)) coordinates.push(path);
  };
  const pushGetAtt = (
    node: Record<string, unknown>,
    value: unknown,
    path: (string | number)[]
  ): void => {
    const target = getAttTarget(node['Fn::GetAtt']);
    const scalar = value === null || typeof value !== 'object';
    if (scalar && servesScalarAttributesAsStrings(target && sources.resourceTypeOf(target))) {
      return;
    }
    push(path, value);
  };
  const walk = (source: unknown, value: unknown, path: (string | number)[]): void => {
    if (value === undefined) return;
    if (source === null || typeof source !== 'object') return;
    if (ancestors.has(source)) return;
    ancestors.add(source);
    try {
      if (Array.isArray(source)) {
        const kept = source.filter((item) => !isNoValue(item));
        if (Array.isArray(value) && value.length === kept.length) {
          kept.forEach((item, index) => walk(item, value[index], [...path, index]));
        }
        return;
      }
      const record = source as Record<string, unknown>;
      const intrinsic = intrinsicKeyOf(record);
      if (intrinsic === undefined) {
        if (!isPlainObject(value)) return;
        for (const [key, child] of Object.entries(record)) {
          if (Object.hasOwn(value, key)) walk(child, value[key], [...path, key]);
        }
        return;
      }
      if (intrinsic === 'Fn::GetAtt') {
        pushGetAtt(record, value, path);
        return;
      }
      if (intrinsic === 'Fn::If') {
        const argument = record['Fn::If'];
        if (Array.isArray(argument) && argument.length === 3 && typeof argument[0] === 'string') {
          const conditions = sources.conditions;
          if (conditions !== undefined && Object.hasOwn(conditions, argument[0])) {
            walk(conditions[argument[0]] ? argument[1] : argument[2], value, path);
          }
        }
        return;
      }
      if (intrinsic === 'Fn::Select') {
        const argument = record['Fn::Select'];
        if (Array.isArray(argument) && argument.length === 2) {
          const index = literalIndex(argument[0]);
          const list = argument[1];
          if (index !== undefined && Array.isArray(list) && index < list.length) {
            walk(list[index], value, path);
          } else if (isPlainObject(list) && intrinsicKeyOf(list) === 'Fn::GetAtt') {
            pushGetAtt(list, value, path);
          }
        }
        return;
      }
    } finally {
      ancestors.delete(source);
    }
  };
  walk(template, resolved, []);
  return coordinates;
}

interface CoordinateTrie {
  typed: boolean;
  children: Map<string, CoordinateTrie>;
}

function segmentKey(segment: string | number): string {
  return `${typeof segment === 'number' ? 'n' : 's'}:${segment}`;
}

function trieOf(coordinates: readonly PayloadCoordinate[]): CoordinateTrie {
  const root: CoordinateTrie = { typed: false, children: new Map() };
  for (const coordinate of coordinates) {
    if (!Array.isArray(coordinate)) continue;
    let node = root;
    for (const segment of coordinate) {
      if (typeof segment !== 'string' && typeof segment !== 'number') break;
      const key = segmentKey(segment);
      let child = node.children.get(key);
      if (child === undefined) {
        child = { typed: false, children: new Map() };
        node.children.set(key, child);
      }
      node = child;
    }
    node.typed = true;
  }
  return root;
}

/** defineProperty because assigning `__proto__` would set the prototype and drop the key. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * For unknown template positions: lists pass as is; CDK's BucketNotificationsHandler depends on
 * stringified booleans (calls .lower()).
 */
function legacyStringify(properties: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === 'boolean' || typeof value === 'number') {
      setOwn(result, key, String(value));
    } else if (isPlainObject(value)) {
      setOwn(result, key, legacyStringify(value));
    } else {
      setOwn(result, key, value);
    }
  }
  return result;
}

export function serializeResourceProperties(
  properties: Record<string, unknown>,
  typedLeaves: readonly PayloadCoordinate[] | undefined
): Record<string, unknown> {
  const leaves = recordedTypedPayloadLeavesOf({ typedPayloadLeaves: typedLeaves });
  if (leaves === undefined) return legacyStringify(properties);
  const walk = (value: unknown, node: CoordinateTrie | undefined): unknown => {
    if (node?.typed === true) return value;
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) {
      return value.map((item, index) => walk(item, node?.children.get(segmentKey(index))));
    }
    if (isPlainObject(value)) {
      const result: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value)) {
        setOwn(result, key, walk(child, node?.children.get(segmentKey(key))));
      }
      return result;
    }
    return value;
  };
  return walk(properties, trieOf(leaves)) as Record<string, unknown>;
}

export function recordedTypedPayloadLeavesOf(record: {
  typedPayloadLeaves?: unknown;
}): PayloadCoordinate[] | undefined {
  const field: unknown = record.typedPayloadLeaves;
  if (!Array.isArray(field)) return undefined;
  const leaves: PayloadCoordinate[] = [];
  for (const coordinate of field) {
    if (
      !Array.isArray(coordinate) ||
      !coordinate.every((segment) => typeof segment === 'string' || typeof segment === 'number')
    ) {
      return undefined;
    }
    leaves.push(coordinate as (string | number)[]);
  }
  return leaves;
}
