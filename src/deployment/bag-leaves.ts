export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function inAwsType(expected: unknown, aws: unknown): unknown {
  if (typeof expected === 'string') {
    if (typeof aws === 'number' && expected.trim() !== '' && Number.isFinite(Number(expected))) {
      return Number(expected);
    }
    if (typeof aws === 'boolean' && /^(?:true|false)$/i.test(expected)) {
      return /^true$/i.test(expected);
    }
  }
  if (typeof aws === 'string' && (typeof expected === 'number' || typeof expected === 'boolean')) {
    return String(expected);
  }
  return structuredClone(expected);
}

export function valueAt(bag: unknown, segments: readonly (string | number)[]): unknown {
  let node = bag;
  for (const seg of segments) {
    if (node === null || typeof node !== 'object') return undefined;
    if (!Object.hasOwn(node, seg)) return undefined;
    node = (node as Record<string | number, unknown>)[seg];
  }
  return node;
}

export function setLeaf(
  bag: Record<string, unknown>,
  segments: readonly (string | number)[],
  value: unknown
): boolean {
  if (segments.length === 0) return false;
  let node: unknown = bag;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!isContainerFor(node, seg)) return false;
    const container = node as Record<string | number, unknown>;
    let child = Object.hasOwn(container, seg) ? container[seg] : undefined;
    if (child === undefined) {
      child = typeof segments[i + 1] === 'number' ? [] : {};
      setOwn(container, seg, child);
    }
    node = child;
  }
  const last = segments[segments.length - 1]!;
  if (!isContainerFor(node, last)) return false;
  setOwn(node as Record<string | number, unknown>, last, value);
  return true;
}

export function deleteLeaf(
  bag: Record<string, unknown>,
  segments: readonly (string | number)[]
): boolean {
  const parent = valueAt(bag, segments.slice(0, -1));
  const last = segments[segments.length - 1];
  if (typeof last !== 'string' || parent === null || typeof parent !== 'object') return false;
  if (Array.isArray(parent)) return false;
  delete (parent as Record<string, unknown>)[last];
  return true;
}

export function isContainerFor(node: unknown, seg: string | number): boolean {
  if (node === null || typeof node !== 'object') return false;
  return Array.isArray(node) === (typeof seg === 'number');
}

export function setOwn(
  target: Record<string | number, unknown>,
  key: string | number,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
