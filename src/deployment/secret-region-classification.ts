import type { StackState } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';

/**
 * `ssm` is listed because a SecureString is secret, and the reference string does not show the
 * parameter's type.
 */
const REPLAY_SECRET_SERVICES: ReadonlySet<string> = new Set([
  'secretsmanager',
  'ssm',
  'ssm-secure',
]);

export type ReplaySecretRegionVerdict =
  | { kind: 'local' }
  | { kind: 'named-region'; secretName: string; region: string }
  | { kind: 'ambiguous'; secretName: string; foreignProducerRegions: string[] };

/**
 * A secret ID may contain colons (ARNs do), so split like resolveSecretsManagerReference, never
 * with split(':')[1].
 */
function secretsManagerSecretId(inner: string): string {
  const afterService = inner.substring('secretsmanager:'.length);
  let stringIdx = afterService.indexOf(':SecretString:');
  let binaryIdx = afterService.indexOf(':SecretBinary:');
  if (stringIdx < 0 && afterService.endsWith(':SecretString')) {
    stringIdx = afterService.length - ':SecretString'.length;
  }
  if (binaryIdx < 0 && afterService.endsWith(':SecretBinary')) {
    binaryIdx = afterService.length - ':SecretBinary'.length;
  }
  const delimiterIdx =
    stringIdx >= 0 && binaryIdx >= 0
      ? Math.min(stringIdx, binaryIdx)
      : stringIdx >= 0
        ? stringIdx
        : binaryIdx;
  return delimiterIdx >= 0 ? afterService.substring(0, delimiterIdx) : afterService;
}

/**
 * Must match resolveSSMReference's GetParameter Name: keep the whole tail (ARN, :version). A
 * colon-less body returns ''.
 */
function ssmParameterName(inner: string): string {
  const serviceEnd = inner.indexOf(':');
  return serviceEnd < 0 ? '' : inner.substring(serviceEnd + 1);
}

function arnRegion(secretId: string): string | undefined {
  if (!secretId.startsWith('arn:')) return undefined;
  const region = secretId.split(':')[3];
  return region ? region : undefined;
}

export function producerRegionsFromState(
  state: Pick<StackState, 'imports' | 'outputReads'>
): string[] {
  const seen = new Set<string>();
  const regions: string[] = [];
  for (const entry of [...(state.imports ?? []), ...(state.outputReads ?? [])]) {
    const canonical = canonicalizeRegion(entry.sourceRegion);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    regions.push(entry.sourceRegion);
  }
  return regions;
}

function secretReferenceName(expression: string): string | undefined {
  const inner = expression.startsWith('{{resolve:')
    ? expression.slice('{{resolve:'.length, -'}}'.length)
    : undefined;
  if (inner === undefined) return undefined;
  const service = inner.split(':')[0];
  if (service === undefined || !REPLAY_SECRET_SERVICES.has(service)) return undefined;
  const secretName =
    service === 'secretsmanager' ? secretsManagerSecretId(inner) : ssmParameterName(inner);
  return secretName ? secretName : undefined;
}

export function regionLessSecretName(expression: string): string | undefined {
  const secretName = secretReferenceName(expression);
  return secretName !== undefined && arnRegion(secretName) === undefined ? secretName : undefined;
}

/**
 * The SDK sends a foreign ARN to the local endpoint. Don't narrow ssm by
 * isRecordedSecretExpression: that store is empty or order-dependent here.
 */
export function classifyReplaySecretRegion(
  expression: string,
  consumerRegion: string,
  importedProducerRegions: readonly string[] | undefined
): ReplaySecretRegionVerdict {
  const secretName = secretReferenceName(expression);
  if (!secretName) return { kind: 'local' };

  const named = arnRegion(secretName);
  if (named !== undefined) {
    return canonicalizeRegion(named) === canonicalizeRegion(consumerRegion)
      ? { kind: 'local' }
      : { kind: 'named-region', secretName, region: named };
  }

  const seen = new Set<string>();
  const foreignProducerRegions: string[] = [];
  for (const candidate of importedProducerRegions ?? []) {
    const canonical = canonicalizeRegion(candidate);
    if (!canonical || canonical === canonicalizeRegion(consumerRegion)) continue;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    foreignProducerRegions.push(candidate);
  }
  if (foreignProducerRegions.length === 0) return { kind: 'local' };
  return { kind: 'ambiguous', secretName, foreignProducerRegions };
}

export type RecordedSecretRegionVerdict =
  | ReplaySecretRegionVerdict
  | { kind: 'recorded-region'; region: string };

export function classifyRecordedSecretRegion(
  expression: string,
  consumerRegion: string,
  importedProducerRegions: readonly string[] | undefined,
  recordedRegions: ReadonlyMap<string, string> | undefined
): RecordedSecretRegionVerdict {
  const recorded = recordedRegions?.get(expression);
  if (recorded === undefined || regionLessSecretName(expression) === undefined) {
    return classifyReplaySecretRegion(expression, consumerRegion, importedProducerRegions);
  }
  return canonicalizeRegion(recorded) === canonicalizeRegion(consumerRegion)
    ? { kind: 'local' }
    : { kind: 'recorded-region', region: recorded };
}
