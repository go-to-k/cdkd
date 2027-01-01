import type { ResourceState } from '../../../types/state.js';
import type { Logger } from '../../../types/config.js';
import type { DeployEngineOptions } from '../options.js';
import type { BuildResolverContextFn } from '../resolver-context.js';
import type { NoEchoPositionSourcesFn } from '../noecho.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
import { logOnlyValuesOf } from '../../secret-redaction/log-only.js';

export interface OutputsDeps {
  options: Pick<DeployEngineOptions, 'strictGetAtt' | 'inheritedSecrets' | 'parameters'>;
  logger: Pick<Logger, 'warn' | 'debug'>;
  resolver: Pick<IntrinsicFunctionResolver, 'resolve'>;
  buildResolverContext: BuildResolverContextFn;
  noEchoPositionSources: NoEchoPositionSourcesFn;
  /** What a binding that kept each parameter's text untrimmed gives for `node`, where one did. */
  untrimmed?: (
    node: unknown,
    resources: Record<string, ResourceState>,
    stackName: string,
    asRecorded?: true
  ) => Promise<unknown>;
}

/** What a dry run could not settle; `resolveOutputs` fills the writable fields. */
export interface OutputsPreview {
  /** Outputs the last deploy skipped under this same template. */
  readonly skipped: ReadonlySet<string>;
  outputNames: ReadonlySet<string>;
  /** Export names a deploy may publish, hold another value under, or refuse. */
  uncertainNames: Set<string>;
  /** Outputs whose export name did not resolve, so it may be any name. */
  unknownNames: Set<string>;
}

/** Replaced per deploy(), never module-global (--stack-concurrency runs several engines). */
export class OutputsRunState {
  outputSecrets: RecordedSecretValues = new Map();
  /** Re-read at every redaction: a part that outlived the drain cap records into its pass map late. */
  outputsPassSecretMaps: RecordedSecretValues[] = [];
  outputsPrintingBags: RecordedSecretValues[] = [];
  /** Null prototype: keys are template-controlled output names (__proto__). */
  outputsTemplateSource: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  /** Reset by every resolveOutputs; read right after that call returns. */
  resolvedExportNames: string[] = [];
  carriedExportAliasRefusal:
    | ((outputKey: string, exportName: string) => string | undefined)
    | undefined;
  /** Reset only by replacing OutputsRunState; a second reset in resolveOutputs would mask it. */
  skippedOutputs: Record<string, string> | undefined;
  /**
   * False once an outputs pass threw partway: the source is partial and the redacted bag is the
   * previous deploy's.
   */
  outputsSourceUsable = true;
  outputProvenanceSinks = new Map<string, RecordedSecretValues>();
  maskReadOutputs = new Set<string>();
  outputsResolvedThisRun = new WeakSet<object>();
  /** Resolved outputs with some carried from the record: which ones were carried. */
  carriedOutputKeys = new WeakMap<object, readonly string[]>();
  resolvedOutputsBag: Record<string, unknown> | undefined = undefined;
  /** The same outputs before an unchanged one took its stored text. Never persist or log. */
  resolvedOutputTexts: Record<string, unknown> | undefined = undefined;

  importedCredentialNeedles(): string[] {
    return this.outputsPrintingBags.flatMap((bag) => [...(logOnlyValuesOf.get(bag) ?? [])]);
  }
}
