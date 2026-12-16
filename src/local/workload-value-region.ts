import { firstUsableRegion } from 'cdk-local/internal';
import { canonicalizeRegion } from '../utils/aws-partition.js';

/**
 * The region cdkd's own AWS call for a workload VALUE goes to (go-to-k/cdkd#8404).
 *
 * A value addressed by ARN lives in the ARN's region, and nowhere else: Secrets
 * Manager and SSM answer a full ARN from another region with
 * `ResourceNotFoundException` / `ParameterNotFound`, and the ECS agent fetches
 * a task `Secrets` entry from the region its ARN names. So the ARN's region
 * outranks every configured one (`--region`, `AWS_REGION`, the emulator run's
 * `config` default, the profile's). `fallback` is the region the caller would
 * otherwise use, for a value with no ARN (or an ARN with an empty region segment).
 *
 * cdk-local's `{{resolve:...}}` resolver applies the same order
 * (`firstUsableRegion(ref.arnRegion, opts.region)`); this is cdkd's spelling of
 * it, folded like every other region cdkd hands an SDK client (the endpoint is
 * case-sensitive, #1836).
 */
export function regionForWorkloadValue(
  value: string,
  fallback: string | undefined
): string | undefined {
  const region = firstUsableRegion(arnRegion(value), fallback);
  return region === undefined ? undefined : canonicalizeRegion(region);
}

/** The region segment of `value` when it is an ARN (`arn:<partition>:<service>:<region>:...`). */
export function arnRegion(value: string): string | undefined {
  if (!value.startsWith('arn:')) return undefined;
  const parts = value.split(':');
  if (parts.length < 6) return undefined;
  return parts[3] || undefined;
}
