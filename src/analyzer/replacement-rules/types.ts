export interface ReplacementSiblings {
  readonly oldProperties: Readonly<Record<string, unknown>>;
  readonly newProperties: Readonly<Record<string, unknown>>;
  readonly physicalId?: string | undefined;
  /** What AWS reported when the record was written. */
  readonly observedProperties?: Readonly<Record<string, unknown>> | undefined;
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
  /**
   * Measured: AWS replaces when the value becomes an empty string. The deploy judges the resolved
   * value, so a stateful type must not be listed: its refusal would move from the plan to mid-deploy.
   */
  replacedWhenEmptied?: ReadonlySet<string>;
}
