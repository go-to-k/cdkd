import {
  activateWorkloadAwsWiring,
  applyWorkloadAwsWiringToEnv,
  attachLoopbackForwarder,
  awsEmulatorEnvName,
  effectiveLoopbackPorts,
  ensureForwarderImage,
  firstUsableRegion,
  getActiveWorkloadAwsWiring,
  getAwsEndpointOverride,
  isAwsServiceRoutedToEmulator,
  isRealAwsSentinel,
  takeAwsEmulatorStateSourceHint,
  resolveAwsEmulatorOption,
  resolveHostDefaultCredentials,
  type AwsEmulatorWorkload,
  type AwsEndpointOverride,
  type WorkloadAwsWiring,
} from 'cdk-local/internal';
import { CdkdError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { applyRoleArnForLocal } from './local-role-arn.js';
import { CONTAINER_AWS_CREDENTIALS_PATH } from '../cli/commands/local-profile-credentials-file.js';
import { resolveSdkDefaultRegion } from '../cli/region-options.js';
import { emulatorDefaultRegion, namedEnvAwsRegion } from '../utils/emulator-default-region.js';

export interface LocalAwsWiringOptions {
  awsEmulator?: string | boolean | undefined;
  caBundle?: string | undefined;
  profile?: string | undefined;
  pull?: boolean | undefined;
  envVars?: string | undefined;
  singleWorkload?: boolean | undefined;
}

/**
 * Call before --role-arn is applied and before any AWS client is built, so all of them follow the
 * emulator.
 */
export async function activateLocalAwsWiring(options: LocalAwsWiringOptions): Promise<void> {
  assertAwsEmulatorValue(options.awsEmulator);
  try {
    await activateWorkloadAwsWiring({
      awsEmulator: options.awsEmulator,
      caBundle: options.caBundle,
      profile: options.profile,
      pull: options.pull,
      // A pipe-backed --env-vars file can be read only once; readEnvVarsFileText gives later reads
      // the same text.
      envVars: options.envVars,
      singleWorkload: options.singleWorkload,
    });
  } catch (err) {
    // Chain the error's cause, not the error itself, which would print its text twice.
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : undefined;
    throw new CdkdError(
      err instanceof Error ? err.message : String(err),
      'LOCAL_AWS_WIRING_FAILED',
      cause
    );
  }
}

export async function activateLocalAwsAndRoleArn(
  options: LocalAwsWiringOptions & { roleArn?: string | undefined; region?: string | undefined }
): Promise<void> {
  await activateLocalAwsWiring(options);
  await applyRoleArnForLocal({ roleArn: options.roleArn, region: options.region });
}

/** Never echo the rejected value: userinfo, query or fragment may carry a credential. */
export function assertAwsEmulatorValue(flag: string | boolean | undefined): void {
  const value = resolveAwsEmulatorOption(flag);
  if (typeof value !== 'string') return;
  const where = `--aws-emulator (or ${awsEmulatorEnvName()})`;
  let u: URL | undefined;
  try {
    u = new URL(value);
  } catch {
    u = undefined;
  }
  if (
    u === undefined
      ? /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(value) || /[?#]/.test(value)
      : u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== ''
  ) {
    throw new CdkdError(
      `${where} must be a bare scheme://host:port URL; the value carries a user name, password, ` +
        'query or fragment, which is not shown here. Remove it.',
      'LOCAL_AWS_WIRING_FAILED'
    );
  }
  if (u === undefined || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
    throw new CdkdError(
      `${where} takes an http(s) URL such as https://127.0.0.1:9297, and the value given is not ` +
        'one. The URL is OPTIONAL, so a value right after the flag is taken as the URL: put ' +
        '--aws-emulator after the target, or write --aws-emulator=<url>.',
      'LOCAL_AWS_WIRING_FAILED'
    );
  }
}

export interface WiredMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

export async function applyLocalAwsWiring(
  wiring: WorkloadAwsWiring,
  env: Readonly<Record<string, string>>,
  extraMounts: readonly WiredMount[],
  takenContainerPaths: readonly string[]
): Promise<{ env: Record<string, string>; extraMounts: WiredMount[] }> {
  // cdkd-local-env-identity: the host's default credential chain, read by
  // cdk-local's `resolveHostDefaultCredentials` WITHOUT its env link once a
  // `--role-arn` assume is recorded (`applyRoleArnForLocal`), so it is the
  // caller's own identity, never cdkd's deploy role; it only fills an env the
  // command's own credential flags left empty.
  const needsDefaults = wiring.mode === 'forward' && !env['AWS_ACCESS_KEY_ID'];
  const defaults = needsDefaults ? await resolveHostDefaultCredentials() : undefined;
  // cdkd-local-env-identity: `--assume-role` under `--aws-emulator`
  // (go-to-k/cdkd#6252): the execution role's credentials the EMULATOR's STS
  // issued take the emulator keys' place, as `--assume-task-role`'s do
  // (#6147). Only a triple cdkd itself recorded from the emulator qualifies,
  // so no other credential survives the replacement.
  const roleCreds = wiring.mode === 'emulator' ? emulatorIssuedCredentialsIn(env) : undefined;
  const wiredEnv = applyWorkloadAwsWiringToEnv(
    env,
    roleCreds ? { ...wiring, emulatorCredentials: roleCreds } : wiring,
    defaults
  );
  const emulatorOnly = workloadGetsEmulatorKeysOnly(env, wiring);
  const mounts = extraMounts.filter(
    (m) => !emulatorOnly || m.containerPath !== CONTAINER_AWS_CREDENTIALS_PATH
  );
  const taken = new Set([...takenContainerPaths, ...mounts.map((m) => m.containerPath)]);
  for (const m of wiring.mounts) {
    if (!taken.has(m.containerPath)) mounts.push({ ...m, readOnly: true });
  }
  return { env: wiredEnv, extraMounts: mounts };
}

export function loopbackPortsFor(
  wiring: WorkloadAwsWiring,
  env: Readonly<Record<string, string>>,
  network: string | undefined
): number[] {
  if (network !== 'host') return effectiveLoopbackPorts(env, wiring);
  const mixed = wiring.mixed;
  if (mixed && effectiveLoopbackPorts(env, wiring).includes(mixed.resignPort)) {
    throw new CdkdError(
      'A run with "real-aws" exceptions (AWS Emulator mixed mode) cannot use the host network: its ' +
        're-signing sidecar listens on the workload\'s own loopback. Drop the "real-aws" exceptions or the ' +
        'host network.',
      'LOCAL_AWS_EMULATOR_FORWARDER_FAILED'
    );
  }
  return [];
}

export async function prepareLocalLoopbackForwarder(wiring: WorkloadAwsWiring): Promise<void> {
  try {
    await ensureForwarderImage(wiring.skipPull === true);
  } catch (err) {
    if (wiring.mode === 'emulator' || wiring.mixed) {
      throw new CdkdError(
        `--aws-emulator: the loopback forwarder image could not be pulled: ${(err as Error).message}`,
        'LOCAL_AWS_EMULATOR_FORWARDER_PULL_FAILED'
      );
    }
  }
}

/**
 * `docker restart` ends the forwarder (shared pid namespace); omit `ports` to re-attach the
 * previous set.
 */
export async function attachLocalLoopbackForwarder(
  containerId: string,
  ports?: readonly number[]
): Promise<void> {
  const wiring = getActiveWorkloadAwsWiring();
  if (!wiring) return;
  try {
    await (ports === undefined
      ? attachLoopbackForwarder(containerId, wiring)
      : attachLoopbackForwarder(containerId, wiring, ports));
  } catch (err) {
    throw new CdkdError(
      err instanceof Error ? err.message : String(err),
      'LOCAL_AWS_EMULATOR_FORWARDER_FAILED',
      err instanceof Error ? err : undefined
    );
  }
}

export async function profileCredentialsForWorkload<T>(
  profile: string | undefined,
  resolve: (profile: string) => Promise<T>
): Promise<T | undefined> {
  if (!profile || localAwsEmulatorActive()) return undefined;
  return resolve(profile);
}

/**
 * Set both AWS_REGION and AWS_DEFAULT_REGION: boto3 reads the latter, which may hold a forwarded
 * host value.
 */
export function setContainerRegion(env: Record<string, string>, region: string | undefined): void {
  if (!region) return;
  const folded = canonicalizeRegion(region);
  env['AWS_REGION'] = folded;
  env['AWS_DEFAULT_REGION'] = folded;
}

/**
 * No us-east-1 fallback on purpose. Under --aws-emulator, the AWS_REGION cdkd copied from config
 * ranks with the profile, not the host env.
 */
export async function resolveContainerRegion(sources: {
  region?: string | undefined;
  stackRegion?: string | undefined;
  stateRegion?: string | undefined;
  profile?: string | undefined;
}): Promise<string | undefined> {
  const named = firstUsableRegion(
    sources.region,
    namedEnvAwsRegion(),
    process.env['AWS_DEFAULT_REGION'],
    sources.stackRegion,
    sources.stateRegion,
    emulatorDefaultRegion()
  );
  if (named) return canonicalizeRegion(named);
  const fromProfile = firstUsableRegion(await resolveSdkDefaultRegion(sources.profile));
  return fromProfile ? canonicalizeRegion(fromProfile) : undefined;
}

export function localAwsEmulatorActive(): boolean {
  return getActiveWorkloadAwsWiring()?.mode === 'emulator';
}

export function localAwsEmulatorCredentials():
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | undefined {
  const wiring = getActiveWorkloadAwsWiring();
  return wiring?.mode === 'emulator' ? wiring.emulatorCredentials : undefined;
}

interface EmulatorIssuedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

const emulatorIssued = new Map<string, EmulatorIssuedCredentials>();

export function keepEmulatorIssuedCredentials<T extends EmulatorIssuedCredentials>(creds: T): T {
  if (localAwsEmulatorActive()) {
    emulatorIssued.set(creds.accessKeyId, {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    });
  }
  return creds;
}

function emulatorIssuedCredentialsIn(
  env: Readonly<Record<string, string | undefined>>
): EmulatorIssuedCredentials | undefined {
  // cdkd-local-env-identity: only COMPARED with a triple the emulator's STS
  // issued for a role flag (`--assume-role`); nothing is copied out of `env`.
  const id = env['AWS_ACCESS_KEY_ID'];
  const secret = env['AWS_SECRET_ACCESS_KEY'];
  const token = env['AWS_SESSION_TOKEN'];
  const creds = id === undefined ? undefined : emulatorIssued.get(id);
  return creds && creds.secretAccessKey === secret && creds.sessionToken === token
    ? creds
    : undefined;
}

export function stateRoleRecordIsEmulatorSide(): boolean {
  return mixedModeActive() && !realAwsException('IAM');
}

export function workloadGetsEmulatorKeysOnly(
  env: Readonly<Record<string, string | undefined>>,
  wiring: WorkloadAwsWiring | undefined
): boolean {
  if (!wiring) return false;
  if (wiring.mode === 'emulator') return true;
  if (!wiring.mixed) return false;
  return !Object.entries(env).some(([k, v]) => k !== 'AWS_ENDPOINT_URL' && isRealAwsSentinel(k, v));
}

export function taskRoleAssumedInRealAws(
  env: Readonly<Record<string, string | undefined>>,
  wiring: WorkloadAwsWiring | undefined
): boolean {
  if (wiring?.mode === 'emulator') return false;
  if (!wiring?.mixed) return true;
  return isRealAwsSentinel('AWS_ENDPOINT_URL_STS', env['AWS_ENDPOINT_URL_STS']);
}

export function mixedModeActive(): boolean {
  return getActiveWorkloadAwsWiring()?.mixed !== undefined;
}

export interface StateRecordProvenance {
  realSideLogicalIds?: readonly string[] | undefined;
}

/**
 * Unknown provenance is not real: in mixed mode only a record proven read from real AWS may supply
 * a role for real STS.
 */
export function stateRecordIsVerifiedReal(
  record: StateRecordProvenance | undefined,
  logicalId: string
): boolean {
  if (!mixedModeActive()) return true;
  return record?.realSideLogicalIds?.includes(logicalId) === true;
}

export function stateRecordProvenance(record: unknown): StateRecordProvenance {
  const ids =
    record && typeof record === 'object'
      ? (record as { realSideLogicalIds?: unknown }).realSideLogicalIds
      : undefined;
  return Array.isArray(ids) && ids.every((i) => typeof i === 'string')
    ? { realSideLogicalIds: ids as string[] }
    : {};
}

export function realAwsException(service: string, workload?: AwsEmulatorWorkload): boolean {
  return mixedModeActive() && !isAwsServiceRoutedToEmulator(service, workload);
}

export function mixedModeEmulatorOverride(): AwsEndpointOverride | undefined {
  return getAwsEndpointOverride() ?? getActiveWorkloadAwsWiring()?.mixed?.emulatorClientOverride;
}

export function warnAwsEmulatorStateSourceHint(dropped: number, stateSourceGiven: boolean): void {
  if (dropped === 0 || stateSourceGiven) return;
  const hint = takeAwsEmulatorStateSourceHint();
  if (hint !== undefined) getLogger().warn(hint);
}

export { getActiveWorkloadAwsWiring };

export function imageRecordIsRealSide(
  repoLogicalId: string,
  realSideLogicalIds: readonly string[] | undefined
): boolean {
  if (!mixedModeActive()) return realAwsException('STS');
  return stateRecordIsVerifiedReal({ realSideLogicalIds }, repoLogicalId);
}

export function imageRecordOnRunSide(
  repoLogicalId: string,
  realSideLogicalIds: readonly string[] | undefined
): boolean {
  if (!mixedModeActive()) return true;
  return imageRecordIsRealSide(repoLogicalId, realSideLogicalIds) === realAwsException('STS');
}
