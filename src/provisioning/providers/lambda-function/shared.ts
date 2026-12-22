import { safeStringify, verbosePointerTail } from '../../../utils/aws-failure-text.js';
import type { CapacityProviderConfig } from '@aws-sdk/client-lambda';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  isRetryableTransientError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import {
  createMaskedLogSinks,
  isSecretDerivedValue,
  MASK_WALK_DEPTH_CAP_MARKER,
  MASK_WALK_MAX_DEPTH,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { withMemberResets } from './member-resets.js';

export function isFunctionName(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/**
 * Changes on any code/config update and on PutRuntimeManagementConfig, so `create` drops its token
 * after that call.
 */
export function functionIdentityToken(
  arn: string | undefined,
  lastModified: string | undefined
): string | undefined {
  if (typeof arn !== 'string' || arn === '') return undefined;
  if (typeof lastModified !== 'string' || lastModified === '') return undefined;
  const ms = Date.parse(lastModified);
  if (Number.isNaN(ms)) return undefined;
  return `${arn}@${ms}`;
}

type NamePair = readonly [raw: unknown, name: string | undefined];

/**
 * Shorter names are not substring needles: masking them inside fixed wording would hint at the
 * secret.
 */
const SELF_NEEDLE_MIN_LENGTH = 3;

/** Built per call, never cached: the provider serves concurrent resources. */
export function lambdaOperationSinks(
  logger: { debug(message: string): void; warn(message: string): void },
  maskSecrets: MaskerFn | undefined,
  namePairs: readonly NamePair[],
  bag?: unknown
): MaskedLogSinks {
  const base = createMaskedLogSinks(logger, maskSecrets);
  const pairs = [...namePairs, ...jsonEscapedPairs(bag)];
  const secretNames = new Set<string>();
  for (const [raw, name] of pairs) {
    if (typeof name === 'string' && name !== '' && isSecretDerivedValue(raw, base.mask)) {
      secretNames.add(name);
    }
  }
  // Pass the ORIGINAL pairs: a rotated recorded name qualifies only through its previous raw
  // value.
  const needled = withDerivedNameMasks(
    logger,
    base,
    pairs.filter(
      (pair): pair is readonly [unknown, string] =>
        typeof pair[1] === 'string' && pair[1].length >= SELF_NEEDLE_MIN_LENGTH
    )
  );
  if (secretNames.size === 0) return needled;
  const mask: MaskerFn = (text: string) =>
    secretNames.has(text) ? MASK_WALK_DEPTH_CAP_MARKER : needled.mask(text);
  return {
    mask,
    value: (value: unknown) => mask(String(value)),
    debug: (message: string) => logger.debug(mask(message)),
    warn: (message: string) => logger.warn(mask(message)),
  };
}

function jsonEscapedPairs(bag: unknown): NamePair[] {
  const out: NamePair[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      const once = JSON.stringify(value).slice(1, -1);
      if (once === value) return;
      out.push([value, once]);
      out.push([value, JSON.stringify(once).slice(1, -1)]);
      return;
    }
    if (depth >= MASK_WALK_MAX_DEPTH || typeof value !== 'object' || value === null) return;
    for (const entry of Array.isArray(value) ? value : Object.values(value)) {
      walk(entry, depth + 1);
    }
  };
  walk(bag, 0);
  return out;
}

function lambdaStatusParts(response: unknown, withReasons: boolean): string[] {
  const config = (response as { Configuration?: unknown } | null | undefined)?.Configuration;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return [];
  const fields = config as Record<string, unknown>;
  const status: Array<[string, unknown]> = [
    ['State', fields['State']],
    ['StateReasonCode', fields['StateReasonCode']],
    ['StateReason', fields['StateReason']],
    ['LastUpdateStatus', fields['LastUpdateStatus']],
    ['LastUpdateStatusReasonCode', fields['LastUpdateStatusReasonCode']],
    ['LastUpdateStatusReason', fields['LastUpdateStatusReason']],
  ];
  const parts: string[] = [];
  for (const [key, value] of status) {
    if (!withReasons && (key === 'StateReason' || key === 'LastUpdateStatusReason')) continue;
    if (typeof value === 'string' && value !== '') parts.push(`${key}=${value}`);
  }
  return parts;
}

/**
 * A waiter failure's `reason` holds the whole GetFunction response (env vars, presigned URL), so
 * it is withheld.
 */
function describeLambdaWaiterFailure(error: unknown, withReasons = true): string | undefined {
  if (!(error instanceof Error)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.message);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || !('state' in parsed)) return undefined;
  const result = parsed as { state?: unknown; reason?: unknown; observedResponses?: unknown };
  const parts = lambdaStatusParts(result.reason, withReasons);
  const reason = result.reason;
  if (typeof reason === 'object' && reason !== null) {
    const r = reason as { name?: unknown; Message?: unknown };
    const name = typeof r.name === 'string' ? r.name : undefined;
    const message = typeof r.Message === 'string' ? r.Message : undefined;
    const shownMessage = withReasons ? message : undefined;
    if (name !== undefined || shownMessage !== undefined) {
      parts.push(`error=${[name, shownMessage].filter((v) => v !== undefined).join(': ')}`);
    }
  }
  const observed = result.observedResponses;
  if (typeof observed === 'object' && observed !== null && !Array.isArray(observed)) {
    let withheldKeys = 0;
    const statusLines: Array<{ line: string; classifies: boolean }> = [];
    let withheldErrors = 0;
    for (const [key, count] of Object.entries(observed)) {
      if (isResponseBodyKey(key)) {
        withheldKeys += 1;
        continue;
      }
      // An error poll's AWS message quotes the caller's ARN; only `<status>: OK` may reach the
      // thrown message.
      if (!withReasons && !/^\d{3}: OK$/.test(key)) {
        withheldErrors += 1;
        continue;
      }
      statusLines.push({
        line: `${key} (x${String(count)})`,
        classifies: classifiesAsRetryable(key),
      });
    }
    const keep = new Set<number>();
    for (const classifies of [true, false]) {
      const indexes = statusLines.flatMap((entry, i) =>
        entry.classifies === classifies ? [i] : []
      );
      for (const i of indexes.slice(-MAX_OBSERVED_STATUS_LINES)) keep.add(i);
    }
    const omittedKeys = statusLines.length - keep.size;
    if (omittedKeys > 0) parts.push(`${omittedKeys} more observed status line(s) omitted`);
    parts.push(...statusLines.flatMap((entry, i) => (keep.has(i) ? [entry.line] : [])));
    if (withheldErrors > 0) parts.push(`${withheldErrors} observed error message(s) withheld`);
    if (withheldKeys > 0) parts.push(`${withheldKeys} observed response(s) withheld`);
  }
  const state = typeof result.state === 'string' ? result.state : 'failure';
  const fixed = typeof reason === 'string' && reason !== '' ? `: ${reason}` : '';
  return (
    `waiter ${state}${fixed} ` +
    `(${parts.length > 0 ? parts.join(', ') : 'no function status reported'}). ` +
    `Any response payload is withheld because it embeds the whole GetFunction ` +
    `response, environment variables included; run \`aws lambda get-function\` for the detail.`
  );
}

function isResponseBodyKey(key: string): boolean {
  if (/(?:^|: )Deserialization error for body:/.test(key)) return true;
  return key.startsWith('{') || key.startsWith('[');
}

const MAX_OBSERVED_STATUS_LINES = 5;

function classifiesAsRetryable(line: string): boolean {
  return isRetryableTransientError(undefined, line);
}

/**
 * Rewrites the error in place: it must stay the direct `cause` for classifiers; unmasked
 * payload-free text goes one level deeper.
 */
export function withholdWaiterPayload(
  error: unknown,
  mask: MaskerFn,
  debug?: (line: string) => void
): { masked: string; described: string } | undefined {
  const described = describeLambdaWaiterFailure(error);
  if (described === undefined || !(error instanceof Error)) return undefined;
  const text = mask(described);
  const reasonFree = describeLambdaWaiterFailure(error, false) ?? described;
  let thrownText = text;
  if (reasonFree !== described) {
    debug?.(text);
    thrownText = mask(reasonFree) + verbosePointerTail();
  }
  const original = error.message;
  const name = safeStringify(error.name);
  const header = `${name}: ${original}`;
  const stack = typeof error.stack === 'string' ? error.stack : '';
  try {
    Object.defineProperty(error, 'message', {
      value: text,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    Object.defineProperty(error, 'stack', {
      value: stack.startsWith(header)
        ? `${name}: ${text}${stack.slice(header.length)}`
        : `${name}: ${text}`,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    // runCli's fatal console.error would print this unmasked link; every command must stay inside
    // withErrorHandling.
    if (text !== described && (error as { cause?: unknown }).cause === undefined) {
      Object.defineProperty(error, 'cause', {
        value: new Error(described),
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {
    // a frozen error cannot be rewritten
  }
  return { masked: thrownText, described };
}

export const LAMBDA_CLEANUP_DELETE_MAX_ATTEMPTS = 3;

export const LATEST_PUBLISHED = '$LATEST.PUBLISHED';

/**
 * Absent ExecutionEnvironmentMemoryGiBPerVCpu is sent as 2 (CloudFormation resets it); absent
 * PerExecutionEnvironmentMaxConcurrency is kept.
 */
export function capacityProviderConfigForUpdate(
  config: CapacityProviderConfig | undefined,
  readbackPrevious?: { previous: unknown }
): CapacityProviderConfig | undefined {
  return withMemberResets('CapacityProviderConfig', config, readbackPrevious) as
    | CapacityProviderConfig
    | undefined;
}

export function refuseManagedInstancesPropertiesWithoutCapacityProvider(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: { replayingState?: boolean | undefined; physicalId?: string | undefined },
  warn: (message: string) => void
): void {
  if (properties['CapacityProviderConfig'] !== undefined) return;
  // A replay must warn, not refuse: imported or old records can hold these on a plain function.
  // cfn-verdict: lambda-function-capacity-provider-members (dated in scripts/cfn-verdicts.ts, #8006)
  const declared = [
    properties['PublishToLatestPublished'] !== undefined ? 'PublishToLatestPublished' : undefined,
    properties['FunctionScalingConfig'] !== undefined ? 'FunctionScalingConfig' : undefined,
  ].filter((key): key is string => key !== undefined);
  if (declared.length === 0) return;
  const named = declared.join(' and ');
  if (context.replayingState === true) {
    warn(
      `Lambda function ${logicalId} records ${named} without CapacityProviderConfig; ` +
        `ignoring ${declared.length === 1 ? 'it' : 'them'} for this replay.`
    );
    return;
  }
  throw markNonRetryable(
    new ProvisioningError(
      `Lambda function ${logicalId} declares ${named} without CapacityProviderConfig: AWS ` +
        `applies ${declared.length === 1 ? 'it' : 'them'} to Lambda Managed Instances functions ` +
        `only. Add a capacity provider, or remove ${named}.`,
      resourceType,
      logicalId,
      context.physicalId
    )
  );
}

/** Refused even on replay: AWS always rejects these on Image functions. */
export function refuseImageFunctionUnsupported(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  physicalId?: string
): void {
  if (properties['PackageType'] !== 'Image') return;
  const declared = [
    properties['CodeSigningConfigArn'] !== undefined ? 'CodeSigningConfigArn' : undefined,
    properties['RuntimeManagementConfig'] !== undefined ? 'RuntimeManagementConfig' : undefined,
  ].filter((key): key is string => key !== undefined);
  if (declared.length === 0) return;
  // markNonRetryable: the user-chosen logical id in the message must not match the retry table.
  throw markNonRetryable(
    new ProvisioningError(
      `Lambda function ${logicalId} is a container-image function (PackageType: Image), ` +
        `and AWS rejects ${declared.join(' and ')} on one: an image carries its own runtime ` +
        `and Lambda code signing does not apply to images. Remove ` +
        `${declared.length === 1 ? 'it' : 'them'} from the function's properties.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function inlineCodeFileNameForRuntime(runtime: string | undefined): string {
  if (runtime?.startsWith('python')) return 'index.py';
  return 'index.js';
}

export const SEPARATELY_APPLIED_KEYS: ReadonlySet<string> = new Set([
  'Tags',
  'ReservedConcurrentExecutions',
  'RecursiveLoop',
  'CodeSigningConfigArn',
  'RuntimeManagementConfig',
  'FunctionScalingConfig',
]);
