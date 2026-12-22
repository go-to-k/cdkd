/**
 * Key rules shared by deploy, scrub and diff: if the two outputs bags disagree on a key's owner,
 * another output's secret reference is persisted.
 */
export {
  isOutputSuppressedByCondition,
  collectPublishedOutputNames,
  collectDeclaredOutputNames,
  isExportAliasCollision,
} from './outputs-export-alias/names.js';
export {
  exportNameSecretExposure,
  exportNameNoEchoParameters,
  carriedExportAliasExposure,
  isNoEchoOnlyExposure,
  noEchoParameterValueSeed,
  isWholeDynamicReferenceValue,
} from './outputs-export-alias/secret-scan.js';
export {
  secretBearingExportNameWarning,
  noEchoParameterExportNameWarning,
  type SecretSafeKeyDisplay,
  secretSafeKeyDisplay,
  secretBearing,
  WITHHELD_NAME_DISPLAY,
  displayTextOrWithheld,
  secretBearingStateKeyWarning,
  exportAliasCollisionWarning,
  exportAliasCollisionScrubWarning,
} from './outputs-export-alias/warnings.js';
