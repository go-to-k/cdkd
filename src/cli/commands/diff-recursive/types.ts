import type { PassedParameterClass } from '../../../deployment/masked-property-fingerprints.js';
import type { SsmWrites } from '../../../analyzer/run-ssm-writes.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { MovedTo, RefactorSides } from '../../../analyzer/refactor-hints.js';
import type {
  CrossStackPreview,
  MovedNestedOutputs,
} from '../../../analyzer/cross-stack-preview.js';
import type { CreateRouteOf } from '../../../deployment/deploy-engine/update-policy.js';
import type { NoEchoMacCache } from './noecho-macs.js';
import type { MacWriteOnlyLookups } from '../../../deployment/deploy-engine/update/noecho-macs.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../types/state.js';
import type { CanonicalizePropertiesFn } from '../../../analyzer/diff-calculator.js';
import type { ProducerLookup } from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type { StateNamingSecrets } from '../../../deployment/secret-name-needles.js';
import type { StaleAttributeHealer } from '../../../deployment/stale-attribute-heal.js';
import type { LiveDbInstanceZoneReader } from '../../../deployment/zoneless-db-instance-heal.js';
import type { DestructiveChange, KeptOldCopy } from '../../../analyzer/destructive-changes.js';
import type { SettledRead } from '../../../analyzer/moved-grants.js';
import type { SecurityDiff } from '../../../analyzer/security-diff.js';
import type { UndecidedGates } from '../../../analyzer/undecided-gates.js';
import type { AllowedChange, ChangeAllowance } from '../../../analyzer/allow-change.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type { ReferenceProvenance } from '../../../types/state.js';
import type { MayWriteSsm } from './run-written-ssm.js';

export interface DiffTreeNode {
  /**
   * Nested child: the state-key form `<parent>~<childLogicalId>`, not a physical CloudFormation
   * name.
   */
  stackName: string;
  displayName: string;
  region: string;
  changes: Map<string, ResourceChange>;
  constructPath?: StackDiffResult['constructPath'];
  checkChanges?: StackDiffResult['checkChanges'];
  securityDiff?: StackDiffResult['securityDiff'];
  settledOutput?: StackDiffResult['settledOutput'];
  ccApiRoutes: Map<string, string[]>;
  refactorHints?: ReadonlyMap<string, MovedTo>;
  refactorSides?: RefactorSides;
  /** Outputs the deploy may add, change or remove, by a value this diff does not know. */
  undecidedOutputs?: readonly string[];
  outputChanges: OutputChange[];
  adoptedOrphans: string[];
  blocking: string[];
  /**
   * Record keys the diff could not read, kept apart so entry keys cannot imitate containers; they
   * must count as changes for --fail.
   */
  unreadable: string[];
  unreadableContainers: UnreadableContainer[];
  unreadableOrphans: Array<string | null>;
  destructiveChanges: DestructiveChange[];
  keptOldCopies?: KeptOldCopy[];
  ownNameHolders?: string[];
  children: DiffTreeNode[];
}

export type CcRouteUnavailableReason = (resourceType: string) => string | undefined;

export type UnreadableContainer = 'resources' | 'orphans';

/** What the parent's record and plan say about the row of the nested stack being diffed. */
export interface ParentRowInputs {
  /** A condition this diff cannot decide may take the row, and the nested stack, away. */
  undecided?: boolean;
  changedParameters: ReadonlySet<string>;
  /** Parameters fed by a value the parent's diff does not know. */
  unread?: ReadonlySet<string>;
  /** The deploy runs the nested stack although the row may be unchanged. */
  mayRun?: boolean;
  record?: ResourceState | undefined;
  /** The deploy runs it only to give a masked output again. */
  runsForRead?: boolean;
  recordedAttributes?: Readonly<Record<string, unknown>> | undefined;
}

export interface StackDiffResult {
  changes: Map<string, ResourceChange>;
  undecidedGates: UndecidedGates;
  undecidedOutputs: readonly string[];
  constructPath: (logicalId: string) => string | undefined;
  checkChanges: (
    allowance: ChangeAllowance,
    check: 'any-change' | 'destructive' | 'broadening',
    checkedChildren?: ReadonlySet<string>
  ) => Promise<{
    allowed: AllowedChange[];
    hasResourceChanges: boolean;
    outputsUncertain: boolean;
    destructiveChanges: DestructiveChange[];
  }>;
  /** What this deploy makes of an output of this stack; UNMASKED, like `securityDiff`'s input. */
  settledOutput: (name: string) => Promise<SettledRead>;
  /** What this deploy makes of a value a nested stack's `Parameters` pass. */
  settledValue: (raw: unknown) => Promise<SettledRead>;
  /** Every nested stack must be noted before `securityDiff` or `settledOutput` is asked. */
  noteNestedOutputs: (logicalId: string, output: StackDiffResult['settledOutput']) => void;
  childStackTags?: ReadonlyMap<string, Record<string, string> | undefined>;
  /** What a nested stack is told of the parameters its row passes; no secret value. */
  passedInputs?: (rowParameters: unknown) => Promise<PassedInputs>;
  readsMoved: (nestedOutputs: MovedNestedOutputs) => (value: unknown) => boolean;
  /** What this stack's own resources write to SSM, by logical ID. */
  ssmWrites: (nestedOutputs: MovedNestedOutputs) => Promise<Map<string, SsmWrites>>;
  movedOutputs: (
    nestedOutputs: MovedNestedOutputs,
    parentRow: ParentRowInputs
  ) => ReadonlySet<string>;
  /** Whether an unresolved value of this stack's template holds a reference to a secret. */
  readsSecret: (value: unknown) => boolean;
  readsUndecided: ((value: unknown) => boolean) | undefined;
  /** Reads UNMASKED changes; nothing unmasked may leave except through this node's printing mask. */
  securityDiff: (allowance?: ChangeAllowance) => Promise<SecurityDiff>;
  /** Before a nested stack is walked, every output of an updated one counts as moved. */
  outputChanges: OutputChange[];
  /** The same rows once every nested stack is walked. */
  outputChangesAfter: (nestedOutputs: MovedNestedOutputs) => OutputChange[];
  adoptedOrphans: string[];
  adoptedRecords: Record<string, ResourceState>;
  blocking: string[];
  deployRefusals: string[];
  unreadableOrphans: Array<string | null>;
  /** Walk this, not the raw template, or a condition-false row the deploy DELETEs looks live. */
  effectiveTemplate: CloudFormationTemplate;
  printingSecrets: RecordedSecretValues;
  /** Mask-only needles: never part of printingSecrets. */
  derivedNames: RecordedSecretValues;
  secretNamedRecords: RecordedSecretValues;
  namingSecretsFor: (resources: Readonly<Record<string, ResourceState>>) => StateNamingSecrets;
  /** UNMASKED, for resolution only; anything printed from it must be masked by printingSecrets. */
  resolvedParameters: Record<string, unknown> | undefined;
  /** The text each Number parameter was given. UNMASKED. */
  numberText: ReadonlyMap<string, string>;
  /** What `Fn::Join` / `Fn::Sub` write for a Number parameter (`givenNumberTexts`). UNMASKED. */
  givenTexts?: ReadonlyMap<string, string | readonly string[]>;
  conditions: Record<string, boolean> | undefined;
  /** What an earlier cdkd bound; set where a parameter or a mapping holds a reference. UNMASKED. */
  earlier?: () => Promise<BoundForChildren>;
  /** What a binding that kept each text untrimmed gave; set where one was padded. UNMASKED. */
  untrimmed?: () => Promise<BoundForChildren>;
  knownConditions: Record<string, boolean> | undefined;
  /** `knownConditions` without those reading a value only the deploy settles. */
  settledConditions: Record<string, boolean> | undefined;
  trust: NodeTrust;
}

export type SecretTokensByParameter = ReadonlyMap<string, ReadonlySet<string>>;

export interface ComputeStackDiffOptions {
  ssmNameHeal?: 'apply' | 'pending';
  forcedNestedChildRuns?: ReadonlySet<string>;
  outsideReadChildRuns?: ReadonlySet<string>;
  unfinishedChildren?: ReadonlySet<string>;
  stackTags?: Readonly<Record<string, string>>;
  parameters?: Record<string, unknown>;
  canonicalizeProperties?: CanonicalizePropertiesFn;
  ccRouteUnavailableReason?: CcRouteUnavailableReason;
  cfnFallback?: boolean;
  updatePolicy?: boolean;
  replaceResources?: ReadonlySet<string>;
  createRouteOf?: CreateRouteOf;
  preflight?: NodePreflight;
  producerLookup?: ProducerLookup;
  consumerAccount?: string;
  crossStackPreview?: CrossStackPreview;
  recordCrossStackPreview?: boolean;
  secretFedNames?: ReadonlySet<string>;
  noEchoMacCache?: NoEchoMacCache;
  macWriteOnlyLookups?: MacWriteOnlyLookups;
  /**
   * A deleted nested child diffs against an empty template, so only the parent's evidence can
   * force secret withholding on.
   */
  inheritSecretBearingTemplate?: boolean;
  /** Pass the condition-pruned template: the raw one would re-orphan a resource an Fn::If excludes. */
  previewOrphanAdoption?: (
    state: StackState,
    effectiveTemplate: CloudFormationTemplate,
    stackName: string,
    region: string
  ) => Promise<{ adopted: Record<string, ResourceState>; refusals: string[] }>;
  inheritedSecrets?: RecordedSecretValues;
  inheritedSecretTokens?: SecretTokensByParameter;
  inheritedDerivedNames?: RecordedSecretValues;
  inheritedNoEchoParameters?: ReadonlySet<string>;
  inheritedNoEchoParametersAnyVerdict?: ReadonlySet<string>;
  attributeHealer?: StaleAttributeHealer;
  readLiveDbInstanceZone?: LiveDbInstanceZoneReader;
  parentUnresolvedParameters?: ReadonlySet<string>;
  /** Parameters fed by a value the parent's own plan moves: their readers are unknown here. */
  parentMovedParameters?: ReadonlySet<string>;
  parentRow?: ParentRowInputs;
  settledParentParameter?: (name: string) => Promise<SettledRead>;
  /** The caller walks the nested stacks and then takes the rows of `outputChangesAfter`. */
  nestedStacksWalked?: boolean;
  parentSecretParameters?: ReadonlySet<string>;
  mayWriteSsm?: MayWriteSsm;
  /** What the deploy has written to SSM by the time it reaches this stack. */
  ssmWritesBefore?: SsmWrites;
  /**
   * Set for the user-named stack only: a child's preview never resolves parent-supplied secrets
   * and could report a false change.
   */
  previewMaskedInputs?: boolean;
  /** Set for every nested stack, as its deploy gets them. */
  inheritedInputs?: PassedInputs;
  nestedTemplates?: Readonly<Record<string, string>>;
  refusalRecovery?: LockRecoveryContext;
  inheritedReferenceProvenance?: ReadonlyMap<string, ReferenceProvenance>;
  /** The secret references a nested stack is handed: what its parent's deploy resolves for it. */
  handedDownTokens?: ReadonlySet<string>;
  /** What an earlier cdkd's diff handed the nested stack. */
  earlier?: EarlierInputs;
  /** What a diff that bound each text untrimmed handed the nested stack. UNMASKED. */
  untrimmed?: { parameters: Record<string, unknown> };
}

export interface BoundForChildren {
  mergedParameters: Record<string, unknown> | undefined;
  numberText: ReadonlyMap<string, string>;
  givenTexts?: ReadonlyMap<string, string | readonly string[]>;
  conditions: Record<string, boolean> | undefined;
  effectiveTemplate: CloudFormationTemplate;
}

export interface EarlierInputs {
  parameters: Record<string, unknown>;
  parentUnresolvedParameters?: ReadonlySet<string>;
  inheritedSecretTokens?: SecretTokensByParameter;
  inheritedReferenceProvenance?: ReadonlyMap<string, ReferenceProvenance>;
}

export interface PassedInputs {
  classes: ReadonlyMap<string, PassedParameterClass>;
  texts: ReadonlyMap<string, unknown>;
  /** The parents' Number respellings in the texts they pass, as the deploy hands them down. */
  numberRespellings?: ReadonlyMap<string, string>;
}

export interface NodeTrust {
  parameters: ReadonlySet<string>;
  conditions: ReadonlySet<string>;
  resources: ReadonlySet<string>;
}

export interface NodePreflight {
  registry: ProviderRegistry;
  inStackRegion?: <T>(run: () => Promise<T>) => Promise<T>;
  underCondition?: string;
  /** Judge a deploy that passes no flags: a refusal only a flag lifts blocks instead of warning. */
  withoutFlags?: boolean;
}
