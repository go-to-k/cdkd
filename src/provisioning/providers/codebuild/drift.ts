import { coerceCfnBoolean } from '../../config-shape.js';

const TYPE = 'AWS::CodeBuild::Project';

/**
 * The project's pair canonicalizer: {@link withoutUnsentBatchReportMode}
 * (go-to-k/cdkd#7729), then the `EncryptionDisabled` rule below.
 *
 * Compare a project's `LogsConfig.S3Logs.EncryptionDisabled` with an ABSENT
 * value as `false`, the documented default (go-to-k/cdkd#6659).
 *
 * `BatchGetProjects` omitted `encryptionDisabled` for a project created
 * without a `logsConfig`, and reported `false` after `drift --revert` re-sent
 * the recorded `LogsConfig` without it (measured on real AWS). A baseline
 * captured before that write then read as drifted against the same live
 * setting on every run, and each revert sent the same block again.
 *
 * Only that absent / `false` pair is folded, by completing the absent side
 * with `false`: a `true` on either side is compared as before, so an
 * out-of-band change of the setting still drifts, and `drift --revert`, which
 * sends the returned baseline, sends the `false` explicitly. A side with no
 * `LogsConfig.S3Logs` object (a template baseline that declares none) is left
 * as it is: the comparator does not walk it there. Pure; returns both inputs
 * by identity when nothing applies.
 */
export function canonicalizeDriftPair(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  if (resourceType !== TYPE) return { baseline, aws };
  return canonicalizeS3LogsEncryption(withoutUnsentBatchReportMode(baseline), aws);
}

/**
 * Whether a CFn `Source` block reports build status to the source provider,
 * the one case where CodeBuild accepts `BuildBatchConfig.BatchReportMode`
 * (go-to-k/cdkd#7729). The value may arrive as the string `"true"`.
 *
 * PRIMARY source only: a direct `CreateProject` (us-east-1) with a NO_SOURCE
 * or CODECOMMIT primary and a GITHUB `SecondarySources` entry reporting build
 * status was refused with the same "Cannot override batch report mode when
 * 'Report build statuses to source provider ...' is not selected", while the
 * same project without the mode was created.
 *
 * Source TYPE is not consulted. Only GITHUB was measured (CloudFormation kept
 * the mode with `ReportBuildStatus: true`); GITHUB_ENTERPRISE, BITBUCKET and
 * GITLAB(_SELF_MANAGED) need accounts this repo cannot measure with. They are
 * treated alike on the basis of AWS's refusal text, which names the
 * report-build-status setting and no source type.
 */
export function sourceReportsBuildStatus(source: unknown): boolean {
  if (!isPlainObject(source)) return false;
  return coerceCfnBoolean(source['ReportBuildStatus']) === true;
}

/**
 * Drop `BuildBatchConfig.BatchReportMode` from a baseline whose primary
 * `Source` does not report build status (go-to-k/cdkd#7729). `mapProperties`
 * never sends it there, as CloudFormation does not, so the live project never
 * holds it, and a template baseline that declares it would read as drifted on
 * every run. Dropping it from the baseline changes nothing `drift --revert`
 * sends, since the mapper omits it either way. Returns the input by identity
 * when nothing applies.
 */
function withoutUnsentBatchReportMode(bag: Record<string, unknown>): Record<string, unknown> {
  const batch = bag['BuildBatchConfig'];
  if (!isPlainObject(batch) || !('BatchReportMode' in batch)) return bag;
  if (sourceReportsBuildStatus(bag['Source'])) return bag;
  const { BatchReportMode: _dropped, ...rest } = batch;
  return { ...bag, BuildBatchConfig: rest };
}

function canonicalizeS3LogsEncryption(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const recorded = s3LogsOf(baseline);
  const live = s3LogsOf(aws);
  if (recorded === undefined || live === undefined) return { baseline, aws };
  const recordedValue = recorded['EncryptionDisabled'];
  const liveValue = live['EncryptionDisabled'];
  if (recordedValue === undefined && liveValue === false) {
    return { baseline: withEncryptionDisabledFalse(baseline, recorded), aws };
  }
  if (liveValue === undefined && recordedValue === false) {
    return { baseline, aws: withEncryptionDisabledFalse(aws, live) };
  }
  return { baseline, aws };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function s3LogsOf(bag: Record<string, unknown>): Record<string, unknown> | undefined {
  const logs = bag['LogsConfig'];
  if (!isPlainObject(logs)) return undefined;
  const s3 = logs['S3Logs'];
  return isPlainObject(s3) ? s3 : undefined;
}

function withEncryptionDisabledFalse(
  bag: Record<string, unknown>,
  s3Logs: Record<string, unknown>
): Record<string, unknown> {
  const logs = bag['LogsConfig'] as Record<string, unknown>;
  return {
    ...bag,
    LogsConfig: { ...logs, S3Logs: { ...s3Logs, EncryptionDisabled: false } },
  };
}
