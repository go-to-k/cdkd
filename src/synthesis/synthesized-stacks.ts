import type { StackInfo } from './assembly-reader.js';

/**
 * Must hold the same objects `synthesize` returns (no copies), so later in-place macro expansion
 * is visible.
 */
let lastSynthesizedStacks: readonly StackInfo[] = [];

export function rememberSynthesizedStacks(stacks: readonly StackInfo[]): void {
  lastSynthesizedStacks = stacks;
}

export function synthesizedStacks(): readonly StackInfo[] {
  return lastSynthesizedStacks;
}
