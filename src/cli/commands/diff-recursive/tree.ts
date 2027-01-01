import type { DestructiveChange } from '../../../analyzer/destructive-changes.js';
import { dependsOnUndecidedCondition } from '../../../analyzer/undecided-gates.js';
import type { DiffTreeNode } from './types.js';

export function nodeHasChanges(node: DiffTreeNode): boolean {
  for (const change of node.changes.values()) {
    if (change.changeType !== 'NO_CHANGE') return true;
  }
  if (node.destructiveChanges.some(dependsOnUndecidedCondition)) return true;
  return nodeHasOtherChanges(node);
}

export function nodeHasOtherChanges(node: DiffTreeNode): boolean {
  // An adopted NO_CHANGE record, a dropped state row or an old-copy delete is still pending work
  // for `--fail`.
  return (
    node.outputChanges.length > 0 ||
    (node.undecidedOutputs?.length ?? 0) > 0 ||
    node.adoptedOrphans.length > 0 ||
    unreadableCount(node) > 0 ||
    node.destructiveChanges.some((change) => change.oldCopy === true)
  );
}

export function unreadableCount(node: DiffTreeNode): number {
  return node.unreadable.length + node.unreadableContainers.length + node.unreadableOrphans.length;
}

/** Kept out of `treeHasChanges`: `--fail` reports drift, and a refusal is not a delta. */
export function countBlocking(node: DiffTreeNode): number {
  return node.blocking.length + node.children.reduce((n, c) => n + countBlocking(c), 0);
}

export function treeIsWorthRendering(node: DiffTreeNode): boolean {
  return treeHasChanges(node) || countBlocking(node) > 0 || (node.keptOldCopies?.length ?? 0) > 0;
}

export function treeHasChanges(node: DiffTreeNode): boolean {
  if (nodeHasChanges(node)) return true;
  return node.children.some(treeHasChanges);
}

export function treeDestructiveChanges(node: DiffTreeNode): DestructiveChange[] {
  return [...node.destructiveChanges, ...node.children.flatMap(treeDestructiveChanges)];
}
