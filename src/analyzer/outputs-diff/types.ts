import type { SecretSafeKeyDisplay } from '../../deployment/outputs-export-alias.js';

export type OutputChangeType = 'ADD' | 'MODIFY' | 'REMOVE';

export interface OutputChange {
  name: string;
  changeType: OutputChangeType;
  oldValue?: unknown;
  newValue?: unknown;
  /**
   * The deploy moves what the output reads. `newValue` is then the value current state gives, if
   * it gives one: it decides what to mask, and is never printed.
   */
  newValueKnownAfterDeploy?: true;
  isExport: boolean;
  /** Never emit `oldValue` (renderers or `--json`) when set: it may be legacy secret plaintext. */
  oldValueRedacted?: boolean;
  /** Withheld because no desired value says whether it holds a secret; `cdkd scrub` is no remedy. */
  oldValueUnproven?: true;
  /**
   * Set only when not `safe`. Renderers print this verdict's text, never a separately sanitised
   * copy of the key.
   */
  nameDisplay?: SecretSafeKeyDisplay;
}

export interface ResolvedTemplateOutputs {
  outputs: Record<string, unknown>;
  exportNames: Set<string>;
  resolutionFailed: boolean;
  /**
   * Output names only, never `Export.Name` aliases: the no-change merge derives aliases from the
   * template itself.
   */
  failedOutputKeys: Set<string>;
  /**
   * True only when every failure is in `failedOutputKeys`. When false, suppress the section, don't
   * merge: a carried key renders no row and could hide a real change.
   */
  failuresMirrorDeploy: boolean;
  /**
   * Failed keys are absent from `outputs`; callers must not treat them as REMOVE (deploy keeps
   * them as undefined).
   */
  failedKeys: Set<string>;
  /** The failed outputs whose value only the deploy can give, as far as the caller knows. */
  pendingOutputs: Set<string>;
  /** The export names pending outputs publish. */
  pendingExportNames: Set<string>;
  /** Something failed that waiting for the deploy does not explain. */
  failedOtherwise: boolean;
  /** Each key the deploy writes, a pending one too, and the output whose value it carries. */
  owners: Map<string, string>;
  /** Includes condition-skipped outputs: their stored values would otherwise print as REMOVE rows. */
  secretSourceKeys: Set<string>;
  declaredKeys: Set<string>;
  templateHasSecretReference: boolean;
  secretBearingExportNames: string[];
  /**
   * Stored alias rows under these names are shown withheld, never by name: the name holds a
   * `NoEcho` value.
   */
  refusedNoEchoExportNames: string[];
  /**
   * Judged under ANY `Fn::If` verdict: an older binary may have published a name with other values
   * or branches.
   */
  exportNameReadsNoEcho: boolean;
}
