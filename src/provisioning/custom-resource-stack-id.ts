/**
 * Update/Delete must send the recorded StackId, never a recomputed one; absent means an old
 * record, which keeps the legacy syntheticStackId.
 */
export function recordedCustomResourceStackIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function customResourceStackIdField(value: unknown): { customResourceStackId?: string } {
  const recorded = recordedCustomResourceStackIdOf(value);
  return recorded === undefined ? {} : { customResourceStackId: recorded };
}
