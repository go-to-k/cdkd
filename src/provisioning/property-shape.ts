/** Refuse only array-versus-object: a legacy `Json` property accepts a string. */
import { displayIdent } from '../utils/display-safe.js';
import { CFN_REFUSED_PROPERTY_SHAPES, PROPERTY_SHAPES } from './property-shape.generated.js';
import { decodePathTrie } from './path-trie.js';

export interface ShapeNode {
  kind?: 'array' | 'object';
  readonly props: Map<string, ShapeNode>;
  items?: ShapeNode;
}

export interface PropertyShapeViolation {
  readonly resourceType: string;
  readonly path: string;
  readonly expected: 'array' | 'object';
  readonly found: 'array' | 'object';
}

const treeCache = new Map<string, ShapeNode>();

export function buildShapeTree(rows: Readonly<Record<string, 'array' | 'object'>>): ShapeNode {
  const root: ShapeNode = { props: new Map() };
  for (const [path, kind] of Object.entries(rows)) {
    let node = root;
    for (const segment of path.split('.')) {
      const name = segment.replace(/(\[\])+$/, '');
      let child = node.props.get(name);
      if (!child) {
        child = { props: new Map() };
        node.props.set(name, child);
      }
      node = child;
      for (let depth = (segment.length - name.length) / 2; depth > 0; depth--) {
        node.items ??= { props: new Map() };
        node = node.items;
      }
    }
    node.kind = kind;
  }
  return root;
}

function treeFor(resourceType: string): ShapeNode | undefined {
  const cached = treeCache.get(resourceType);
  if (cached) return cached;
  const fixture = PROPERTY_SHAPES.get(resourceType);
  const measured = CFN_REFUSED_PROPERTY_SHAPES.get(resourceType);
  let rows: Record<string, 'array' | 'object'>;
  if (fixture !== undefined) rows = JSON.parse(fixture) as Record<string, 'array' | 'object'>;
  else if (measured !== undefined) {
    rows = Object.fromEntries(decodePathTrie<'array' | 'object'>(measured));
  } else return undefined;
  const tree = buildShapeTree(rows);
  treeCache.set(resourceType, tree);
  return tree;
}

function isIntrinsic(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

export function findPropertyShapeViolations(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  tree: ShapeNode | undefined = treeFor(resourceType)
): PropertyShapeViolation[] {
  if (!tree) return [];
  if (typeof templateProperties !== 'object' || templateProperties === null) return [];
  if (Array.isArray(templateProperties)) return [];
  const violations: PropertyShapeViolation[] = [];
  const visit = (value: unknown, node: ShapeNode, path: string): void => {
    if (typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      if (node.kind === 'object') {
        violations.push({ resourceType, path, expected: 'object', found: 'array' });
        return;
      }
      const items = node.items;
      if (items) value.forEach((element, i) => visit(element, items, `${path}[${i}]`));
      return;
    }
    const record = value as Record<string, unknown>;
    if (isIntrinsic(record)) return;
    if (node.kind === 'array') {
      violations.push({ resourceType, path, expected: 'array', found: 'object' });
      return;
    }
    walkMembers(record, node, path);
  };
  const walkMembers = (record: Record<string, unknown>, node: ShapeNode, path: string): void => {
    if (node.props.size === 0) return;
    for (const key of Object.keys(record)) {
      const child = node.props.get(key);
      if (child) visit(record[key], child, path ? `${path}.${key}` : key);
    }
  };
  walkMembers(templateProperties as Record<string, unknown>, tree, '');
  return violations;
}

const KIND_NAME = { array: 'JSONArray', object: 'JSONObject' } as const;

export function buildPropertyShapeMessage(
  logicalId: string,
  violation: PropertyShapeViolation
): string {
  return (
    `  - ${displayIdent(logicalId)} (${violation.resourceType}): #/${violation.path}: ` +
    `expected type: ${KIND_NAME[violation.expected]}, found: ${KIND_NAME[violation.found]}`
  );
}

/** cfn-verdict: property-shape (dated in scripts/cfn-verdicts.ts, #8006) */
export function validatePropertyShapes(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    for (const violation of findPropertyShapeViolations(resourceType, properties)) {
      lines.push(buildPropertyShapeMessage(logicalId, violation));
    }
  }
  if (lines.length === 0) return;

  // cfn-verdict: property-shape (dated in scripts/cfn-verdicts.ts, #8006)
  throw new Error(
    `Properties validation failed: the following resources declare a property ` +
      `whose kind contradicts the resource type's schema:\n` +
      lines.join('\n') +
      `\n\nCloudFormation rejects these templates too. Give each property a list ` +
      `where its schema expects a list and an object where it expects an object.`
  );
}
