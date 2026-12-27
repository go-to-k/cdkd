import {
  type StaleAttributeHealPhase,
  type StaleAttributeHealer,
} from '../stale-attribute-heal.js';
import { type RecordedSecretValues } from '../secret-redaction.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  type ResourceState,
  type StateImportEntry,
  type StateOutputReadEntry,
} from '../../types/state.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import type { ExportIndexStore } from '../../state/export-index-store.js';
import type { CrossStackPreview } from '../../analyzer/cross-stack-preview.js';
import type { AbandonedResolution, RedactedAttributeRead } from './context/refusals.js';

export {
  LOG_TWINS_BY_PASS,
  carriesDynamicReference,
  sitsInsideResolvableReference,
  recordKeptPlaceholder,
  takeKeptPlaceholdersInsideReferences,
  keepsSecretReferenceToken,
} from './context/log-twins.js';
export type { LogTwin, DynamicReferencePass } from './context/log-twins.js';
export {
  NESTED_STACK_RESOURCE_TYPE,
  NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX,
  NESTED_STACK_LOCAL_ARN,
  nestedStackChildRegionFromLocalArn,
  selectIndexPosition,
  DYNAMIC_REFERENCE_PREFIX,
  carriesFetchableDynamicReference,
  NAMELESS_DYNAMIC_REFERENCE_MARKERS,
  isNamelessDynamicReferenceError,
  isDeliberateResolutionRefusal,
} from './context/refusals.js';
export type { AbandonedResolution, RedactedAttributeRead } from './context/refusals.js';
export {
  cachedAccountIdentities,
  cachedAvailabilityZones,
  recordedSecretExpressions,
  cachedEc2InstanceAttributes,
  cachedVpcDefaultSecurityGroups,
  cachedCloudFrontDomainNames,
  cachedSecurityGroupVpcIds,
} from './context/caches.js';
export type {
  AwsAccountInfo,
  CachedAccountIdentity,
  CachedDynamicReference,
  NamedRequestMasks,
} from './context/caches.js';

/**
 * Strip by whether the reference's origin is known, not by resolver identity: a same-region
 * producer resolves on `this`.
 */
export function withoutProducerRegions(
  context: ResolverContext | undefined
): ResolverContext | undefined {
  if (context?.producerRegions === undefined) return context;
  const { producerRegions: _stripped, ...rest } = context;
  return rest;
}

export interface CrossStackRead {
  stackName: string;
  region: string;
  outputKey: string;
  carriesToken: boolean;
  masked: boolean;
  /** Set where the mask itself was served: nothing gave the value under it. */
  unread?: true;
  state?: import('../../types/state.js').StackState;
}

export interface ResolverContext {
  template: CloudFormationTemplate;
  resources: Record<string, ResourceState>;
  parameters?: Record<string, unknown>;
  /** The texts `parameters` were bound from; Conditions read a Number parameter as its text. */
  suppliedParameterTexts?: Readonly<Record<string, string>>;
  /** Compared by `Fn::Equals`; served by `Ref` in Conditions only where no secret can be its text. */
  heldParameterTexts?: ReadonlyMap<string, string | readonly string[]>;
  /** Set inside an `Fn::Select` index a secret can reach: `Ref` serves the bound number, not its text. */
  servesBoundNumbers?: true;
  /** Set by Conditions: each `Fn::Select` node's validated index, for `heldParameterTexts`. */
  selectedPositions?: WeakMap<object, number>;
  conditions?: Record<string, boolean>;
  stateBackend?: S3StateBackend;
  stackName?: string;
  /**
   * `undefined` keeps the legacy `cdkd` tail; a whole StackId (a migrated stack's) is served as
   * is. A function, so a refusal fails only the resource that reads `AWS::StackId`.
   */
  stackIdTail?: () => string | undefined;
  stackIdOverride?: () => string | undefined;
  /**
   * `AWS::StackName` when `stackName` is a nested child's record name, from `resolvedStackNameOf`;
   * reading either pseudo parameter of a nested child without it refuses.
   */
  resolvedStackName?: () => string | undefined | Promise<string | undefined>;
  exportIndex?: ExportIndexStore;
  crossStackPreview?: CrossStackPreview;
  /** Preview only: names whose value the parent stack's deploy moves, so reading one throws. */
  movedInputs?: import('../../analyzer/cross-stack-preview.js').MovedInputs;
  crossStackTaint?: Pick<
    CrossStackPreview,
    'exportTainted' | 'stackOutputTainted' | 'holdsAnyTaint'
  >;
  /**
   * Only Fn::ImportValue goes here (blocks producer destroy); Fn::GetStackOutput is a weak
   * reference and uses recordedOutputReads.
   */
  recordedImports?: StateImportEntry[];
  recordedOutputReads?: StateOutputReadEntry[];
  /** Keyed by secret PLAINTEXT, valued by its `{{resolve:...}}` expression; never log the keys. */
  recordedSecretValues?: RecordedSecretValues;
  /**
   * Never substitute or pre-seed: copy a pair only where a Ref consumes it. Keys are secret
   * plaintext; never log them.
   */
  inheritedSecrets?: RecordedSecretValues;
  /** Whether a parameter is known to hold no secret of a parent stack. */
  holdsPublicParameter?: (name: string) => boolean;
  inheritedPhysicalNameCopies?: ReadonlySet<string>;
  inheritedReferenceProvenance?: ReadonlyMap<
    string,
    import('../../types/state.js').ReferenceProvenance
  >;
  passedParameterClasses?: ReadonlyMap<
    string,
    import('../masked-property-fingerprints/nested-outputs.js').PassedParameterClass
  >;
  /** Absent means `literal`: a token the template spells. */
  provenanceRoute?: 'read';
  /** Receives provenance only, never secret pairs. */
  provenanceSink?: RecordedSecretValues;
  provenanceCapture?: true;
  referencePins?: ReadonlyMap<string, string>;
  /**
   * A `read` resolution records these, not the lookup's version, which differs when the pin could
   * not be read.
   */
  recordedReadVersions?: ReadonlyMap<string, readonly string[]>;
  crossStackReads?: Map<string, CrossStackRead>;
  provenanceSuppressed?: true;
  /** The text being resolved came out of a parameter or a mapping. */
  provenanceThroughParameter?: true;
  /** NoEcho parameters whose text holds a reference; `parameters` holds their values. */
  heldNoEcho?: import('../held-noecho-references.js').HeldNoEchoReferences;
  /** The caller refuses a text it is served for a value that could not be read. */
  serveUnreadNoEcho?: true;
  /**
   * `true`: the caller resolves the references itself, member by member. `as-sent`: what an
   * earlier cdkd made of the text.
   */
  keepHeldText?: true | 'as-sent';
  /** Print-only, log-only needles: read by the render mask, never used to detect or decide. */
  printingSecrets?: RecordedSecretValues;
  /**
   * `true`: the whole attributes bag is NoEcho; a set: only those members. Record as mask-only
   * needles; never substitute the value.
   */
  noEchoAttributeResources?: ReadonlyMap<string, true | ReadonlySet<string>>;
  /** The run's `subFloorNoEchoReads`: a read serving a sub-floor NoEcho value records its key. */
  subFloorNoEchoReads?: Set<string>;
  /** Used only where the record holds the mask; never write these values into any record. */
  noEchoAttributeOverrides?: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  /**
   * Record as LOG-ONLY needles, before logging the value. Leave absent where the bag DECIDES from
   * its log-only needles.
   */
  secretNameNeedles?: (logicalId: string) => ReadonlySet<string> | undefined;
  /** PRINT-ONLY: read by the render mask alone, never by a detector or anything that records. */
  secretNameSink?: RecordedSecretValues;
  /**
   * Print-only. Setting it makes the pass read each producer's state, so only the diff pass sets
   * it.
   */
  producerCredentialSink?: RecordedSecretValues;
  producerSecrets?: (logicalId: string) => RecordedSecretValues | undefined;
  /** The template properties a producer of this run was resolved from, by node identity. */
  producerTemplateProperties?: (logicalId: string) => Record<string, unknown> | undefined;
  producerPreRunPhysicalId?: (logicalId: string) => string | undefined;
  /**
   * What an output of a nested stack this run leaves alone resolves from, if that is known. Adds to
   * `bound` the texts its parameters bind: one with whitespace at an end is trimmed there.
   */
  nestedOutputText?: (logicalId: string, attribute: string, bound?: unknown[]) => unknown;
  /** The value a producer is sent for a property that resolves to `value`: a scalar is converted. */
  valueAsSent?: (
    property: { logicalId: string; path: readonly string[]; source: unknown },
    value: unknown,
    secrets: RecordedSecretValues
  ) => Promise<unknown>;
  /** Whether this run proved that AWS holds what the template gives `property`, NoEcho or not. */
  producerProvenHeld?: (logicalId: string, property: string) => boolean;
  /** Whether the producer's record proves AWS holds what the template writes for this property. */
  producerHoldsTemplateValue?: (logicalId: string, property: string) => Promise<boolean>;
  secretRegionEvidence?: () =>
    | { readonly regions: readonly string[]; readonly complete: boolean }
    | undefined;
  /**
   * Opt-in: pass it only where it is read, since its presence makes masked Ref leaves be skipped.
   * The resolver records, never throws.
   */
  redactedAttributeReads?: RedactedAttributeRead[];
  /** Called for each value read that the records hide, in part or as a whole. */
  onHiddenRead?: () => void;
  /** Set by an enclosing `Fn::Sub` or `Fn::Join`, which may still resolve the references. */
  unresolvedReads?: RedactedAttributeRead[] | undefined;

  /**
   * A non-empty bag MUST fail the operation: abandoned units stay unresolved in the value.
   * `subject` and `message` must be log-safe.
   */
  abandonedResolutions?: AbandonedResolution[];
  conditionResolver?: (conditionName: string) => Promise<boolean>;
  /**
   * Evaluate a Conditions section CloudFormation refuses instead of refusing it. Only for a route
   * reading what an earlier deploy recorded (scrub, import): refusing leaves every condition
   * unknown there, and an Fn::If's other branch unread.
   */
  evaluateRefusedConditionSection?: true;
  bestEffort?: boolean;
  /**
   * Keeps SECRET refs as expressions, matching state. An unclassified `ssm` ref still costs one
   * GetParameter, without decryption.
   */
  skipDynamicReferences?: boolean;

  skippedSecretReferences?: Set<string>;

  /**
   * Never infer from a token's spelling: token text the real pass passes through as text must
   * split as text.
   */
  secretStandInTokens?: ReadonlySet<string>;

  /**
   * Supplying this arms the `ambiguous` refusal: only `cdkd scrub` does, never deploy, and a
   * supplier must not swallow the error.
   */
  producerRegions?: readonly string[];

  attributeHealer?: StaleAttributeHealer;

  deferredReadiness?: {
    awaitReady: (logicalId: string, reason: string) => Promise<void> | undefined;
    readAfterReady: (
      logicalId: string,
      resource: ResourceState
    ) => Promise<import('../stale-attribute-heal.js').StaleAttributeHealOutcome>;
  };

  /** Set only by resolveGetAtt's heal wrapper, never by a caller. */
  staleAttributeHeal?: StaleAttributeHealPhase;
}
