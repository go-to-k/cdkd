export interface ReplacementSiblings {
  readonly oldProperties: Readonly<Record<string, unknown>>;
  readonly newProperties: Readonly<Record<string, unknown>>;
  readonly physicalId?: string | undefined;
  /** The name cdkd generates for this resource now; undefined when that cannot be told. */
  readonly generatedName?: (() => string | undefined) | undefined;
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
}
