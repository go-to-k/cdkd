export type ChangeType = 'CREATE' | 'UPDATE' | 'DELETE' | 'NO_CHANGE';

export interface ResourceChange {
  logicalId: string;

  changeType: ChangeType;

  resourceType: string;

  currentProperties?: Record<string, unknown>;

  desiredProperties?: Record<string, unknown>;

  propertyChanges?: PropertyChange[];

  attributeChanges?: AttributeChange[];

  /** The engine must call the provider although no property changed (no no-change skip). */
  nestedChildHeal?: true;

  /** Set with `nestedChildHeal` when an earlier deploy left the nested stack's update unfinished. */
  nestedChildUnfinished?: true;

  /** Set with `nestedChildHeal` when the row runs only because it passes an SSM-typed key. */
  nestedChildSsmKey?: true;

  /** Set with `nestedChildHeal` when the row runs only for a moved value a template below it reads. */
  nestedChildOutsideRead?: true;

  /** Set with `nestedChildHeal` when the row runs only to give again an output state masks. */
  nestedChildMaskedRead?: true;
  /** With `nestedChildMaskedRead`: the masked outputs that a run does not give again. */
  nestedOutputsLacking?: ReadonlySet<string>;

  /** Planned only because of what it reads: nothing to send where none of that was sent. */
  onlyIfReadMoves?: true;

  /** The engine must call the provider although no property changed (no no-change skip). */
  nestedStackTagsChanged?: true;

  /** Display and approval only: must never set requiresReplacement. */
  providerReplacement?: string;

  /** Set with `providerReplacement` when the type has no update handler. */
  updateUnsupported?: 'will' | 'may';

  prefixRename?: PrefixRenameDirection;
}

export type PrefixRenameDirection = 'drops-prefix' | 'adds-prefix';

export interface AttributeChange {
  attribute: 'DeletionPolicy' | 'UpdateReplacePolicy';
  oldValue: string | undefined;
  newValue: string | undefined;
}

export interface PropertyChange {
  path: string;

  oldValue: unknown;

  newValue: unknown;

  requiresReplacement: boolean;

  updatePolicyReplacement?: true;

  /** requiresReplacement comes only from a flag switched off, so it stands on the new value. */
  switchedOffReplacement?: true;

  /** requiresReplacement rests on a value the deploy may still change: only a ceiling. */
  provisionalReplacement?: true;

  replacementPropagated?: boolean;

  /**
   * newValue embeds pre-deploy ids/attributes: never use it to prove a write-only omission is
   * allowed.
   */
  newValueKnownAfterDeploy?: boolean;

  /** Kept on the row so the NoEcho display mask covers it. */
  newValueTemplate?: unknown;

  /**
   * requiresReplacement is only a ceiling here: the engine drops it if the resolved value equals
   * the record.
   */
  inPlacePropagated?: boolean;

  /**
   * What only an attribute no audit settled brings: the whole row, or just its
   * requiresReplacement. The export guard judges the plan without it.
   */
  unmeasuredMove?: 'row' | 'ceiling';

  /**
   * --require-approval and the destructive report must not count these; the engine never replaces
   * on this alone.
   */
  noEchoPromoted?: true;

  nestedCreateOnlyCeiling?: true;

  maskedExpressionChanged?: true;

  unsettled?: true;

  /** Changed anyway, on a record that may not say what AWS holds. Display only. */
  awsUncertain?: true;

  readProvenancePromoted?: true;
}
