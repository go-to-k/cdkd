/**
 * Change type for resource diff
 */
export type ChangeType = 'CREATE' | 'UPDATE' | 'DELETE' | 'NO_CHANGE';

/**
 * Resource change information
 */
export interface ResourceChange {
  /** Logical ID from CloudFormation template */
  logicalId: string;

  /** Type of change */
  changeType: ChangeType;

  /** Resource type */
  resourceType: string;

  /** Current properties (for UPDATE/DELETE) */
  currentProperties?: Record<string, unknown>;

  /** Desired properties (for CREATE/UPDATE) */
  desiredProperties?: Record<string, unknown>;

  /** Property-level changes (for UPDATE) */
  propertyChanges?: PropertyChange[];

  /**
   * `DeletionPolicy` / `UpdateReplacePolicy` attribute changes (schema v5+).
   * Populated when the template attribute differs from the value recorded in
   * cdkd state. AWS has no API to mutate these attributes per-resource, so
   * the deploy engine handles the change by updating cdkd state only — no
   * provider call. UPDATE classification still fires when only these change
   * (DiffCalculator does not stay at `NO_CHANGE`), so users see the diff
   * instead of `No changes detected`.
   */
  attributeChanges?: AttributeChange[];

  /**
   * go-to-k/cdkd#6282: an `AWS::CloudFormation::Stack` row updated so its
   * child's engine runs and re-spells a pre-#6272 SSM parameter name below
   * it, though no property changed. The engine calls the provider for it
   * (no no-change skip), and `cdkd diff` names why the row updates.
   */
  nestedChildHeal?: true;

  /**
   * go-to-k/cdkd#6871: an `AWS::CloudFormation::Stack` row updated so its
   * child's engine runs and applies the child's changed effective stack tags
   * (this stack's tags plus the row's own `Tags`), though no property changed.
   * The engine calls the provider for it (no no-change skip), and `cdkd diff`
   * names why the row updates.
   */
  nestedStackTagsChanged?: true;

  /**
   * go-to-k/cdkd#6509: the provider carries this UPDATE out by re-creating the
   * resource inside its own `update()` (an SNS subscription's delete-first
   * replacement), with the reason why. Display and approval only: the engine
   * still calls the provider's `update()`, so this never sets
   * `requiresReplacement`. Set by `markProviderReplacements`.
   */
  providerReplacement?: string;

  /**
   * go-to-k/cdkd#7324: the run's naming re-derives this IAM role's or managed
   * policy's declared name in the other stack-name prefix form than the one it
   * is recorded under (`markPrefixRenames`), so updating it renames it. The
   * engine replaces the row create-first, as for a create-only change: the new
   * copy first, the old one deleted in the cleanup phase, or kept under
   * `UpdateReplacePolicy: Retain`. Its template changes carry
   * `requiresReplacement`. A row whose only change is a `NoEcho` promotion is
   * not marked: the engine decides it with the value in hand.
   */
  prefixRename?: PrefixRenameDirection;
}

/**
 * go-to-k/cdkd#7324: how a pending prefix rename moves the name. By default a
 * name an earlier `--prefix-user-supplied-names` run prefixed drops the
 * prefix; a run that keeps the prefix adds it to a name recorded as written.
 */
export type PrefixRenameDirection = 'drops-prefix' | 'adds-prefix';

/**
 * Template-level resource attribute change (schema v5+).
 *
 * `DeletionPolicy` / `UpdateReplacePolicy` are CloudFormation template
 * metadata — they have no AWS API per-resource and are mutated through the
 * cdkd state record alone.
 */
export interface AttributeChange {
  /** Attribute name: `DeletionPolicy` or `UpdateReplacePolicy`. */
  attribute: 'DeletionPolicy' | 'UpdateReplacePolicy';
  oldValue: string | undefined;
  newValue: string | undefined;
}

/**
 * Property-level change
 */
export interface PropertyChange {
  /** Property path (e.g., "Code.S3Key") */
  path: string;

  /** Old value */
  oldValue: unknown;

  /** New value */
  newValue: unknown;

  /** Whether this change requires replacement */
  requiresReplacement: boolean;

  /**
   * go-to-k/cdkd#6437: the replacement comes from the template's
   * `UpdatePolicy.AutoScalingReplacingUpdate` (`WillReplace: true`) under
   * `--update-policy`, not from the property's type: set with
   * `requiresReplacement` by the diff, on an Auto Scaling group's trigger
   * property. The engine refuses such a replacement it cannot make (a named
   * group) instead of reporting an immutable property.
   */
  updatePolicyReplacement?: true;

  /**
   * Set on synthetic changes created by replacement propagation (issue
   * #807): the property's template value did not change, but a resource it
   * references via Ref / Fn::GetAtt will be REPLACED, so the resolved
   * physical ID / ARN it points at will change at deploy time. `oldValue`
   * is the resolved current value (e.g. an old ARN) while `newValue` is the
   * still-unresolved intrinsic — the diff renderer annotates this so the
   * apparent string -> {Ref} delta reads as a propagated replacement rather
   * than a literal value edit.
   */
  replacementPropagated?: boolean;

  /**
   * Set on a change the diff computed on its own (go-to-k/cdkd#6078)
   * whose property also reads a resource this deploy replaces, or an
   * attribute it may move in place. `newValue` was resolved against the
   * CURRENT state, so it embeds the pre-deploy physical id / attribute; the
   * deploy re-resolves the property against the in-flight state and writes
   * the moved value. The renderers show the template value marked
   * `(known after deploy)` instead. Deploy checks cannot use the stale
   * value to prove that a write-only omission is allowed.
   */
  newValueKnownAfterDeploy?: boolean;

  /**
   * The template value of a `newValueKnownAfterDeploy` row, which the
   * renderers print in place of its stale `newValue`. Carried on the row (not
   * read from `ResourceChange.desiredProperties` at render time) so the
   * `NoEcho` display mask covers it like `newValue` (go-to-k/cdkd#4049).
   */
  newValueTemplate?: unknown;

  /**
   * Set on synthetic changes created by IN-PLACE attribute propagation
   * (`DiffCalculator.promoteInPlaceAttributeDependents`, every arm): the
   * property's template value did not change, but an attribute it reads of an
   * updated resource may move. Whether it DID is known only once the deploy
   * resolves the reader, so `requiresReplacement` here is a CEILING, not a
   * verdict: the deploy engine drops it for a path whose resolved value equals
   * the record (go-to-k/cdkd#3662). `replacementPropagated` changes get the
   * same treatment, since their seed can be such a ceiling too.
   */
  inPlacePropagated?: boolean;

  /**
   * Set on an `inPlacePropagated` change whose ONLY cause is a `NoEcho`
   * template parameter the property reads (go-to-k/cdkd#4043): state holds
   * `***` there, so the diff cannot tell whether the value moved, and the
   * engine settles it by a readback that never replaces the resource on its
   * word. `--require-approval` and the destructive report do not count it.
   */
  noEchoPromoted?: true;

  /**
   * Set on a propagated CEILING raised only by a NESTED create-only path of
   * the property (go-to-k/cdkd#8609): the engine lowers it unless the
   * resolved value moved AT one of the type's nested create-only paths,
   * never on a move of the whole property (a mutable sibling).
   */
  nestedCreateOnlyCeiling?: true;

  /**
   * Set on a change only the record's `maskedPropertyFingerprints` detects
   * (go-to-k/cdkd#4451): both sides read `***`, but the property's template
   * expression changed (the text around a secret reference, or its target),
   * or a non-secret input it reads did (go-to-k/cdkd#4543). The diff
   * renderer labels it, since `*** -> ***` reads as no change.
   */
  maskedExpressionChanged?: true;

  /**
   * Set on a change only the record's `unsettledProperties` adds
   * (go-to-k/cdkd#5380): an earlier update of the property failed after an
   * irreversible call, so AWS may hold either side although the template and
   * the record agree. Always in place; the diff renderer labels it.
   */
  unsettled?: true;

  /**
   * Set on an `inPlacePropagated` change the READ-PROVENANCE arm added
   * (state schema v12, go-to-k/cdkd#4852): the property holds a secret token
   * it read from an upstream whose record no longer holds the version the
   * reader recorded. A ceiling like every propagated change; the engine sends
   * it only when the versions it is served moved.
   */
  readProvenancePromoted?: true;
}
