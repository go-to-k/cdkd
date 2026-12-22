/**
 * SDK v3 stays virtual-hosted under an endpoint override, hence botocore's path-style rule.
 * Relative imports need `.ts` (plain node loads this).
 */

import { S3Client } from '@aws-sdk/client-s3';
import { getProfileName, loadSharedConfigFiles } from '@smithy/shared-ini-file-loader';
import { awsClientDefaults, awsEndpointOverrideActive } from './aws-client-defaults.ts';

export type S3AddressingStyle = 'auto' | 'path' | 'virtual';

export const ADDRESSING_STYLE_INI_KEY = 's3.addressing_style';

export const CDK_FORCE_PATH_STYLE_ENV = 'CDK_S3_FORCE_PATH_STYLE';

/** As in the CDK CLI, any non-empty value (`false` and `0` too) forces path-style on. */
function forcedByCdkEnv(): boolean {
  return Boolean(process.env[CDK_FORCE_PATH_STYLE_ENV]);
}

export interface S3AddressingDecision {
  readonly addressingStyle: S3AddressingStyle;
  readonly endpointOverride: boolean;
  readonly forcedByCdkEnv: boolean;
  readonly forcePathStyle: boolean;
  readonly source: 'resolved' | 'env-fallback';
}

export function pathStyleRule(
  addressingStyle: S3AddressingStyle,
  endpointOverride: boolean
): boolean {
  return addressingStyle === 'path' || (endpointOverride && addressingStyle !== 'virtual');
}

let resolved: S3AddressingDecision | undefined;
let resolving: Promise<S3AddressingDecision> | undefined;
let generation = 0;
let buildingProbe = false;
let fallbackNoticed = false;
let debugLog: ((message: string) => void) | undefined;

export function setS3ClientDefaultsDebugLog(sink: ((message: string) => void) | undefined): void {
  debugLog = sink;
}

/** Matches the SDK: the ignore flag counts only as the exact string `true`. */
function envFallbackDecision(): S3AddressingDecision {
  const ignored = process.env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] === 'true';
  const endpointOverride =
    !ignored && Boolean(process.env['AWS_ENDPOINT_URL_S3'] || process.env['AWS_ENDPOINT_URL']);
  const forced = forcedByCdkEnv();
  return {
    addressingStyle: 'auto',
    endpointOverride,
    forcedByCdkEnv: forced,
    forcePathStyle: forced || pathStyleRule('auto', endpointOverride),
    source: 'env-fallback',
  };
}

/**
 * Deferred to the first client build: resolution runs before `--verbose` applies, so a debug line
 * would be dropped.
 */
let pendingNotices: string[] = [];

function currentDecision(): S3AddressingDecision {
  if (resolved !== undefined) {
    if (pendingNotices.length > 0) {
      const lines = pendingNotices;
      pendingNotices = [];
      for (const line of lines) debugLog?.(line);
    }
    return resolved;
  }
  const fallback = envFallbackDecision();
  if (!buildingProbe && !fallbackNoticed) {
    fallbackNoticed = true;
    debugLog?.(
      'S3 client built before the S3 addressing style was resolved: using the ' +
        `environment-only answer (path-style ${fallback.forcePathStyle ? 'on' : 'off'}).`
    );
  }
  return fallback;
}

export interface S3ClientDefaultsOptions {
  explicitEndpoint?: boolean;
}

export function s3ClientDefaults(options: S3ClientDefaultsOptions = {}): { forcePathStyle?: true } {
  // The `--aws-emulator` endpoint serves S3 path-style only.
  if (awsEndpointOverrideActive()) return { forcePathStyle: true };
  const decision = currentDecision();
  const forcePathStyle =
    options.explicitEndpoint === true
      ? decision.forcedByCdkEnv || pathStyleRule(decision.addressingStyle, true)
      : decision.forcePathStyle;
  return forcePathStyle ? { forcePathStyle: true } : {};
}

export function s3AddressingDecision(): S3AddressingDecision {
  return currentDecision();
}

async function readAddressingStyle(
  profile: string | undefined,
  notices: string[]
): Promise<S3AddressingStyle> {
  const { configFile, credentialsFile } = await loadSharedConfigFiles();
  const name = getProfileName({ ...(profile !== undefined && profile !== '' && { profile }) });
  // As in botocore, a credentials-file `s3` section replaces the config file's whole `s3` section.
  const fromCredentials = credentialsFile[name];
  const credentialsHasS3 =
    fromCredentials !== undefined && Object.keys(fromCredentials).some((k) => k.startsWith('s3.'));
  const raw = (credentialsHasS3 ? fromCredentials : configFile[name])?.[ADDRESSING_STYLE_INI_KEY];
  if (raw === undefined) return 'auto';
  const value = raw.trim();
  if (value === 'path' || value === 'virtual' || value === 'auto') return value;
  notices.push(
    'Ignoring an unrecognized s3 addressing_style in the AWS config (expected path, virtual or auto).'
  );
  return 'auto';
}

async function hasConfiguredEndpoint(): Promise<boolean> {
  // No `profile` key: the SDK's configured-endpoint lookup ignores it and reads AWS_PROFILE only.
  buildingProbe = true;
  let probe: S3Client;
  try {
    probe = new S3Client({ ...awsClientDefaults(), ...s3ClientDefaults() });
  } finally {
    buildingProbe = false;
  }
  try {
    const endpoint = await probe.config.serviceConfiguredEndpoint?.();
    return endpoint !== undefined && endpoint !== null && String(endpoint) !== '';
  } finally {
    probe.destroy();
  }
}

async function resolveOnce(
  profile: string | undefined,
  notices: string[]
): Promise<S3AddressingDecision> {
  try {
    const [addressingStyle, endpointOverride] = await Promise.all([
      readAddressingStyle(profile, notices),
      hasConfiguredEndpoint(),
    ]);
    const forced = forcedByCdkEnv();
    return {
      addressingStyle,
      endpointOverride,
      forcedByCdkEnv: forced,
      forcePathStyle: forced || pathStyleRule(addressingStyle, endpointOverride),
      source: 'resolved',
    };
  } catch (error) {
    notices.push(
      'Could not read the S3 endpoint / addressing configuration ' +
        `(${error instanceof Error ? error.name : 'non-Error'}); using the environment-only answer.`
    );
    return envFallbackDecision();
  }
}

function describe(decision: S3AddressingDecision): string | undefined {
  if (!decision.forcePathStyle) return undefined;
  if (decision.forcedByCdkEnv) {
    return (
      `S3 path-style addressing enabled: ${CDK_FORCE_PATH_STYLE_ENV} is set (any non-empty ` +
      'value turns it on, as in the AWS CDK CLI). Unset it to turn it off.'
    );
  }
  const why =
    decision.addressingStyle === 'path'
      ? 'the AWS profile sets s3 addressing_style = path'
      : 'an S3 endpoint override is configured (AWS_ENDPOINT_URL_S3, AWS_ENDPOINT_URL, or endpoint_url / a services section in the AWS config)';
  const optOut =
    decision.addressingStyle === 'path'
      ? ''
      : ' To keep virtual-hosted URLs, set "addressing_style = virtual" under "s3 =" in the profile.';
  return `S3 path-style addressing enabled: ${why}.${optOut}`;
}

export async function resolveS3ClientDefaults(
  options: { profile?: string | undefined } = {}
): Promise<S3AddressingDecision> {
  if (resolved !== undefined) return resolved;
  if (resolving === undefined) {
    const mine = generation;
    const notices: string[] = [];
    resolving = resolveOnce(options.profile, notices).then((decision) => {
      if (mine !== generation) return decision;
      resolved = decision;
      const line = describe(decision);
      pendingNotices.push(...notices, ...(line !== undefined ? [line] : []));
      return decision;
    });
  }
  return resolving;
}

export function resetS3ClientDefaults(): void {
  resolved = undefined;
  resolving = undefined;
  generation++;
  buildingProbe = false;
  fallbackNoticed = false;
  pendingNotices = [];
}
