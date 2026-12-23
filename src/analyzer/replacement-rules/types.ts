export interface ReplacementSiblings {
  readonly oldProperties: Readonly<Record<string, unknown>>;
  readonly newProperties: Readonly<Record<string, unknown>>;
}

export type ConditionalReplacement = (
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
) => boolean;

export interface ReplacementRule {
  replacementProperties: Set<string>;
  updateableProperties?: Set<string>;
  conditionalReplacements?: Map<string, ConditionalReplacement>;
  /** Measured: AWS replaces when the value becomes an empty string. */
  replacedWhenEmptied?: ReadonlySet<string>;
}
