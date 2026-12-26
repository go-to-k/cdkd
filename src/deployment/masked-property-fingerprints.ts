/**
 * Never hash a secret (confirm oracle): `NoEcho`, `{{resolve:...}}` and derived inputs stay in
 * template form. Older cdkd reads the text field.
 */
export {
  REFUSED_FINGERPRINT,
  maskedPropertyFingerprint,
} from './masked-property-fingerprints/core.js';
export { parameterInputsFor } from './masked-property-fingerprints/input-walk.js';
export type {
  ParameterInput,
  MaskedInputSources,
  NestedTemplate,
  ChildTemplateLoader,
} from './masked-property-fingerprints/input-walk.js';
export {
  nestedStackOutputClass,
  maskedInputFingerprint,
  maskedInputBinding,
  maskedInputProof,
  maskedInputWalk,
  classifyPassedParameters,
  notePassedVersions,
  notePassedInDoubt,
  isPassedInDoubt,
  recordPassedParameterClasses,
  passedParameterTextsFor,
  passedParameterTextsOf,
  recordPassedParameterTexts,
  passedParameterClassesOf,
} from './masked-property-fingerprints/nested-outputs.js';
export type {
  NestedOutputClass,
  PassedParameterClass,
} from './masked-property-fingerprints/nested-outputs.js';
export {
  inputFingerprinter,
  maskableKeysOf,
  possiblyMaskedKeys,
  maskedInputFingerprintsFor,
  maskedPropertyFingerprintsFor,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  movedMaskedProperties,
  passedSecretVerdictOf,
  isUnverifiedPassedSecret,
  withRebaselinedFingerprints,
  isWrittenFromDeployedTemplate,
  markWrittenFromDeployedTemplate,
  withMaskedPropertyFingerprints,
  withUnprovenMasks,
  backfillMaskedPropertyFingerprints,
} from './masked-property-fingerprints/records.js';
export type {
  BindingFingerprinter,
  InputFingerprinter,
  UnverifiedPassedSecret,
  UnverifiedValue,
} from './masked-property-fingerprints/records.js';
export {
  staleLeafInputsVerdict,
  staleNoEchoNonProofs,
} from './masked-property-fingerprints/stale-noecho-cover.js';
export type { StaleLeafInputsVerdict } from './masked-property-fingerprints/stale-noecho-cover.js';
export {
  lacksValueText,
  maskedSpelledFingerprintsFor,
  provesSameReferences,
  readsOtherInputs,
  spelledReferencesVerdict,
  holdsSameReferenceText,
  passedTextVerdict,
  passedVersionsOf,
  valueTextVerdict,
  withSpelledBackfill,
  unrecordedReferencesNote,
} from './masked-property-fingerprints/spelled-references.js';
export {
  maskedPropertyReferenceFingerprintsOf,
  maskedReferenceFingerprintsFor,
  publicReferenceFingerprint,
  publicReferencesMoved,
  publicReferencesOf,
} from './masked-property-fingerprints/public-references.js';
export type {
  PublicReferenceOf,
  ReferenceInputs,
} from './masked-property-fingerprints/public-references.js';
