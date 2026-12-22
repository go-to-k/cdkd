import { producerRecordKey } from '../../state/record-keys.js';

export interface StackTreeEntry {
  stackName: string;
  region?: string;
  parentStack?: string;
  parentLogicalId?: string;
  parentRegion?: string;
}

export interface StackTreeNode extends StackTreeEntry {
  children: StackTreeNode[];
}

/** Bounds the recursion in the child sort, renderer, stackTreeToJson and JSON.stringify. */
export const MAX_STACK_TREE_DEPTH = 100;

export function buildStackTree(entries: readonly StackTreeEntry[]): StackTreeNode[] {
  const refKey = (stackName: string, region?: string): string =>
    producerRecordKey(stackName, region ?? '');

  const byKey = new Map<string, StackTreeNode>();
  for (const entry of entries) {
    byKey.set(refKey(entry.stackName, entry.region), { ...entry, children: [] });
  }

  const parentOf = (node: StackTreeNode): StackTreeNode | undefined =>
    node.parentStack === undefined
      ? undefined
      : byKey.get(refKey(node.parentStack, node.parentRegion));
  const loopMembers = new Set<StackTreeNode>();
  const settled = new Set<StackTreeNode>();
  for (const start of byKey.values()) {
    const path: StackTreeNode[] = [];
    const onPath = new Map<StackTreeNode, number>();
    let current: StackTreeNode | undefined = start;
    while (current !== undefined && !settled.has(current) && !onPath.has(current)) {
      onPath.set(current, path.length);
      path.push(current);
      current = parentOf(current);
    }
    if (current !== undefined && onPath.has(current)) {
      for (const member of path.slice(onPath.get(current)!)) loopMembers.add(member);
    }
    for (const node of path) settled.add(node);
  }

  // Seeding loop members at 0 is what terminates the walk below, which has no visited set of its
  // own.
  const depthOf = new Map<StackTreeNode, number>();
  for (const member of loopMembers) depthOf.set(member, 0);
  for (const start of byKey.values()) {
    if (depthOf.has(start)) continue;
    const path: StackTreeNode[] = [];
    let current: StackTreeNode | undefined = start;
    while (current !== undefined && !depthOf.has(current)) {
      path.push(current);
      current = parentOf(current);
    }
    let depth = current === undefined ? -1 : depthOf.get(current)!;
    for (let i = path.length - 1; i >= 0; i--) {
      depth = depth + 1 > MAX_STACK_TREE_DEPTH ? 0 : depth + 1;
      depthOf.set(path[i]!, depth);
    }
  }

  const roots: StackTreeNode[] = [];
  for (const node of byKey.values()) {
    const parent = parentOf(node);
    if (parent && depthOf.get(node)! > 0) {
      parent.children.push(node);
      continue;
    }
    roots.push(node);
  }

  const cmp = (a: StackTreeNode, b: StackTreeNode): number => {
    if (a.stackName < b.stackName) return -1;
    if (a.stackName > b.stackName) return 1;
    const ar = a.region ?? '￿';
    const br = b.region ?? '￿';
    if (ar < br) return -1;
    if (ar > br) return 1;
    return 0;
  };
  const sortRecursive = (list: StackTreeNode[]): void => {
    list.sort(cmp);
    for (const node of list) sortRecursive(node.children);
  };
  sortRecursive(roots);
  return roots;
}

export function renderStackTreeAscii(
  roots: readonly StackTreeNode[],
  formatLine: (node: StackTreeNode) => string
): string {
  const lines: string[] = [];
  for (const root of roots) {
    lines.push(formatLine(root));
    renderChildren(root.children, '', lines, formatLine);
  }
  return lines.join('\n');
}

function renderChildren(
  children: readonly StackTreeNode[],
  prefix: string,
  out: string[],
  formatLine: (node: StackTreeNode) => string
): void {
  const lastIdx = children.length - 1;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const isLast = i === lastIdx;
    const branch = isLast ? '└── ' : '├── ';
    const childPrefix = isLast ? '    ' : '│   ';
    out.push(`${prefix}${branch}${formatLine(child)}`);
    renderChildren(child.children, prefix + childPrefix, out, formatLine);
  }
}

/** Optional fields are explicit `null` so `--json` has a stable key set. */
export interface StackTreeJson {
  stackName: string;
  region: string | null;
  parentStack: string | null;
  parentLogicalId: string | null;
  parentRegion: string | null;
  children: StackTreeJson[];
}

export function stackTreeToJson(roots: readonly StackTreeNode[]): StackTreeJson[] {
  return roots.map((node) => ({
    stackName: node.stackName,
    region: node.region ?? null,
    parentStack: node.parentStack ?? null,
    parentLogicalId: node.parentLogicalId ?? null,
    parentRegion: node.parentRegion ?? null,
    children: stackTreeToJson(node.children),
  }));
}
