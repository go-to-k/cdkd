/**
 * Resolved secret plaintext must never be persisted or printed. Import from this barrel only,
 * never from a file under secret-redaction/.
 */
export {
  type RecordedSecretValues,
  SECRET_MASK,
  recordResolvedPair,
  mergeResolvedPairs,
  type DynamicReferenceSubstitution,
  type IntrinsicLeafResolution,
  recordIntrinsicLeafResolution,
  intrinsicLeafResolutionOf,
  recordIntrinsicLeafResolutionAs,
  markSameGenerationBag,
  isSameGenerationBag,
  markLeafCertifiedBag,
  isLeafCertifiedBag,
  redactionClaimOf,
  carryRedactionMarks,
} from './secret-redaction/pairs.js';
export {
  type RecordingKind,
  type RecordingPolicy,
  type LiveScopePolicy,
  type RecordingScope,
  openRecordingScope,
  foldRecording,
  recordSecretResolution,
} from './secret-redaction/recording.js';
export {
  recordSecretExpression,
  forgetSecretExpression,
  isRecordedSecretExpression,
  clearRecordedSecretExpressions,
  recordMaskOnlyValue,
  recordMaskOnlyValuesIn,
  recordNoEchoAttributeValues,
  wholeStringLeavesOf,
  carriesSecretMask,
  recordDerivedMaskOnlyValue,
  recordFreshNoEchoValuesIn,
  carryFreshNoEchoMark,
  isSecretExpressionByVerdictOrSpelling,
  recordNoEchoParameterFreshValue,
  isNoEchoParameterPlaintext,
  noEchoParameterPlaintextsOf,
  noEchoParameterValuesOf,
  withoutNoEchoParameterEntries,
  markNoEchoParameterClass,
  freshNoEchoValuesOf,
  isMaskOnlyPlaintext,
} from './secret-redaction/mask-only.js';
export {
  maskFreestandingShortSecrets,
  recordLogOnlyValue,
  carryLogOnlyValues,
  carryLogOnlyValuesCarriedBy,
  recordLogOnlySplitFragments,
  recordPersistedSecretSplitFragments,
  shareLogOnlyValues,
  recordLogOnlyParameterValue,
  literalSplitDelimitersOf,
  printingCorpusOf,
  logOnlyValueCount,
  printedSideValuesOf,
  unionOfSecretBags,
  containsRecordedSecret,
  createUnionSecretMasker,
  hasLogOnlyValues,
  hasMaskableValues,
} from './secret-redaction/log-only.js';
export {
  withoutPhysicalNameCopies,
  withPhysicalNameCopies,
  repairPhysicalNameCopyLeaves,
  embeddedPhysicalNameRewrites,
  replaceEmbeddedPhysicalNameRewrites,
  overlapRuleAnswered,
  withLegacyOverlapScan,
  differingStringLeaves,
  replaceWholeLeaves,
  legacyReferenceLeavesOnly,
  legacyLeavesWithoutMask,
  repairEmbeddedPhysicalNamesTowards,
} from './secret-redaction/redact-state.js';
export {
  attributeIdCopiesOf,
  physicalNameCopiesOf,
  recordAttributeIdCopy,
  recordPhysicalNameCopy,
} from './secret-redaction/physical-name-copies.js';
export {
  embedsFreshNoEchoValue,
  carriesFreshNoEchoValue,
  type FreshNoEchoLeaf,
  type FreshNoEchoClass,
  freshNoEchoLeafPositions,
  recordRecoverableMaskedOutput,
  recoverMaskedOutput,
  heldMaskedOutput,
  clearRecoverableMaskedOutputs,
} from './secret-redaction/fresh-noecho.js';
export {
  splitGetAttStringForm,
  crossStackSourceKey,
  noteSubFloorNoEchoRead,
  recordCrossStackExpression,
  subFloorAttributeOwnerKey,
  subFloorComputedReadKey,
  subFloorLeavesOf,
} from './secret-redaction/cross-stack.js';
export {
  recordNestedStackParameterExpressions,
  nestedStackRowTagSpellingOf,
  carriesInheritedRedaction,
  carriesSubFloorEvidence,
  containsCarriedSubFloorText,
  isCarriedSubFloorText,
  inheritNestedStackParameterAssociations,
  inheritedParameterExpression,
  inheritedRenderedToken,
  withdrawRenderedParameterSpelling,
  recordInheritedParameterRead,
  redactInheritedParameterValue,
} from './secret-redaction/nested-stack.js';
export {
  MIN_NEEDLE_LENGTH,
  DYNAMIC_REFERENCE_INNER,
  WHOLE_DYNAMIC_REFERENCE_PATTERN,
  isSingleDynamicReferenceToken,
  maskMatchSpans,
} from './secret-redaction/rules.js';
export {
  intrinsicSkeletonPattern,
  mixedLiteralAnswered,
  withLegacyMixedScan,
} from './secret-redaction/positions.js';
export {
  identityKeyFor,
  readbackIdentityKeyFor,
  statusCodeKeyedListAt,
} from './secret-redaction/identity-keys.js';
export {
  pathCrossesDottedKey,
  isUncertifiedBaselineMaskPosition,
  spelledKeysOf,
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  dynamicReferenceTokens,
  secretRerenderPairs,
  keepTemplateLiteralLeaves,
  staticTemplateText,
} from './secret-redaction/redact-path.js';
export { spanNamesResolvableService } from './secret-redaction/anchors.js';
export {
  recordedLiteralsAt,
  holdsRecordedLiteral,
  restoreRecordedLiterals,
  keepRecordedLiteralLeaves,
} from './secret-redaction/recorded-literals.js';
export { liveMatchesUnresolvedTokenFrame } from './secret-redaction/unresolved-token-frame.js';
export {
  type ScrubGenerationClaims,
  scrubResourceRecord,
} from './secret-redaction/redact-state.js';
export {
  type RedactionContext,
  type RedactionProvenance,
  redactForState,
} from './secret-redaction/context.js';
export { noEchoOutputsComparison } from './secret-redaction/noecho-outputs-comparison.js';
export {
  type NoEchoCoordinate,
  type NoEchoPositionSources,
  readsNoEchoSource,
  noEchoParametersReadBy,
  noEchoCoordinatesOf,
  noEchoParameterNodesAt,
  recordedNoEchoValuesOf,
  maskWholeValue,
  echoesNoEchoLeaf,
  valueAtCoordinate,
  maskAtCoordinates,
  maskHeldTexts,
  replaceAtCoordinates,
  maskReadbackAtCoordinates,
  maskObservedAtCoordinates,
  readbackPathFor,
  maskedLeafCoordinatesOf,
  recordPassedNoEchoParameters,
  passedNoEchoParametersOf,
  canonicalCoordinates,
  noEchoLeavesOf,
  isStaleNoEchoLeaf,
  isWhollyMask,
  isMarkedCoordinate,
  witnessNormalize,
  noEchoComparison,
  PREVIOUS_NOECHO_VALUE,
} from './secret-redaction/noecho-leaves.js';
export {
  withOffTemplateEchoesMasked,
  maskOffTemplateEchoes,
  observedMaskedLeavesOf,
  leavesInOrderOf,
  withoutObservedMaskedLeaves,
  type OffTemplateEchoRecord,
  type OffTemplateEchoInput,
} from './secret-redaction/off-template-echo.js';
export type { PriorSecretRecord } from './secret-redaction/removed-secret-keys.js';
export {
  withSecretAttributeKeysDropped,
  templateGetAttNamesOf,
} from './secret-redaction/secret-attribute-keys.js';
export { wholeNoEchoEchoTest } from './secret-redaction/whole-noecho-echo.js';
export {
  storedRecordFinisher,
  storedNoEchoInputsKnown,
} from './secret-redaction/stored-record-finish.js';
export {
  withStoredReferencePositionsMasked,
  storedReferenceLeavesPutBack,
} from './secret-redaction/stored-reference-positions.js';
export {
  maskSecretsInText,
  maskRecordedSecretsInText,
  ERROR_CAUSE_MASK_MAX_DEPTH,
  errorCauseChain,
  maskSecretsInError,
  type SecretMasker,
  createSecretMasker,
} from './secret-redaction/mask-errors.js';
