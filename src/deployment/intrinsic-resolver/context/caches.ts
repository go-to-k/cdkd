import { type RetryLogger } from '../../retry.js';
import { clearRecordedSecretExpressions } from '../../secret-redaction.js';

export interface AwsAccountInfo {
  accountId: string;
  region: string;
  partition: string;
}

/** Never cache region or partition here: both depend on the caller. */
export interface CachedAccountIdentity {
  accountId: string;
}

/** Keyed by `credentialFingerprint`: a library caller can switch AWS accounts within one process. */
export const cachedAccountIdentities = new Map<string, CachedAccountIdentity>();

/** Keyed by (credential fingerprint, region): zone lists differ between accounts. */
export const cachedAvailabilityZones = new Map<string, string[]>();

/**
 * `secret` is stored per entry because another region's resolver can retract the process-wide
 * verdict.
 */
export interface CachedDynamicReference {
  value: string;
  secret: boolean;
  version?: string;
  /** The version this process had last written to the secret when the value was read. */
  written?: string;
}

export interface NamedRequestMasks {
  error: (error: unknown) => unknown;
  text: (message: string) => string;
  retryLogger: RetryLogger;
}

/** Expose only `clear`: unscoped `add` / `delete` would bypass the per-scope verdicts. */
export const recordedSecretExpressions = {
  clear: (): void => clearRecordedSecretExpressions(),
};

/**
 * Cache values only, never refusals. Never cache PublicIp / PublicDnsName: an Elastic IP can
 * replace them mid-deploy.
 */
export const cachedEc2InstanceAttributes: Record<string, string> = Object.create(null) as Record<
  string,
  string
>;

/** Null-prototype: keys are state-record physical ids, which may be `constructor` or `__proto__`. */
export const cachedVpcDefaultSecurityGroups: Record<string, string> = Object.create(null) as Record<
  string,
  string
>;
export const cachedCloudFrontDomainNames: Record<string, string> = Object.create(null) as Record<
  string,
  string
>;
export const cachedSecurityGroupVpcIds: Record<string, string> = Object.create(null) as Record<
  string,
  string
>;
