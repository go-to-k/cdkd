import { warnOncePerRun } from '../../utils/log-warning-sink.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { injectiveKey } from '../../state/record-keys.js';
import { displaySafe } from '../../utils/display-safe.js';
import { stringifyValue } from '../../utils/stringify.js';
import {
  MAX_DYNAMIC_REFERENCE_THROTTLE_RETRIES,
  type NamedRequestMasks,
  type ResolverContext,
  dynamicReferenceRetryDelays,
  quotedRender,
} from './support.js';
import { withRetry } from '../retry.js';
import { isThrottlingError, markNonRetryable } from '../retryable-errors.js';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { namedRequestMasks } from './stack-output.js';
import {
  type SecretReadPlace,
  readPlaceMatters,
  readWrittenVersion,
  secretWriteCount,
  writtenSecretEntry,
} from '../../provisioning/secret-written-versions.js';

/**
 * Secret ids may be ARNs containing `:`, so split on `:SecretString:`; match the whole-secret form
 * end-anchored, as names may contain it.
 */
function secretsManagerReferenceParts(inner: string): {
  secretId: string;
  jsonKey: string;
  versionStage: string;
  versionId: string;
} {
  const afterService = inner.substring('secretsmanager:'.length);

  let secretId = '';
  let jsonKey = '';
  let versionStage = '';
  let versionId = '';

  let secretStringIdx = afterService.indexOf(':SecretString:');
  let secretBinaryIdx = afterService.indexOf(':SecretBinary:');
  let delimiterLenAtBinary = ':SecretBinary:'.length;
  let delimiterLenAtString = ':SecretString:'.length;

  if (secretStringIdx < 0 && afterService.endsWith(':SecretString')) {
    secretStringIdx = afterService.length - ':SecretString'.length;
    delimiterLenAtString = ':SecretString'.length;
  }
  if (secretBinaryIdx < 0 && afterService.endsWith(':SecretBinary')) {
    secretBinaryIdx = afterService.length - ':SecretBinary'.length;
    delimiterLenAtBinary = ':SecretBinary'.length;
  }

  const delimiterIdx =
    secretStringIdx >= 0 && secretBinaryIdx >= 0
      ? Math.min(secretStringIdx, secretBinaryIdx)
      : secretStringIdx >= 0
        ? secretStringIdx
        : secretBinaryIdx;
  const delimiterLen =
    delimiterIdx >= 0 && delimiterIdx === secretBinaryIdx
      ? delimiterLenAtBinary
      : delimiterLenAtString;

  if (delimiterIdx >= 0) {
    secretId = afterService.substring(0, delimiterIdx);
    const remaining = afterService.substring(delimiterIdx + delimiterLen);
    const remainingParts = remaining.split(':');
    jsonKey = remainingParts[0] || '';
    versionStage = remainingParts[1] || '';
    versionId = remainingParts[2] || '';
  } else {
    secretId = afterService;
  }
  return { secretId, jsonKey, versionStage, versionId };
}

/** The version this process wrote, for a reference that reads the current one. */
function currentVersionReadOf(inner: string): string | undefined {
  const { secretId, versionStage, versionId } = secretsManagerReferenceParts(inner);
  if (secretId === '' || versionId !== '') return undefined;
  if (versionStage !== '' && versionStage !== 'AWSCURRENT') return undefined;
  return secretId;
}

/** A bare name is read in its client's region: no AWS call, and only when cdkd wrote one. */
async function readPlaceOf(
  resolver: IntrinsicFunctionResolver,
  secretId: string
): Promise<SecretReadPlace | undefined> {
  if (!readPlaceMatters(secretId)) return undefined;
  const client = resolver.clients.clientsForRegion(resolver.explicitRegion).secretsManager;
  return { region: await client.config.region() };
}

export async function writtenVersionReadBy(
  resolver: IntrinsicFunctionResolver,
  inner: string
): Promise<{ readonly versionId: string; readonly arn: string } | undefined> {
  const secretId = currentVersionReadOf(inner);
  if (secretId === undefined) return undefined;
  return writtenSecretEntry(secretId, await readPlaceOf(resolver, secretId));
}

/** How many writes cdkd made to the secret a current-version reference reads. */
export async function secretWriteCountReadBy(
  resolver: IntrinsicFunctionResolver,
  inner: string
): Promise<number | undefined> {
  const secretId = currentVersionReadOf(inner);
  if (secretId === undefined) return undefined;
  return secretWriteCount(secretId, await readPlaceOf(resolver, secretId));
}

export async function resolveSecretsManagerReference(
  resolver: IntrinsicFunctionResolver,
  inner: string,
  context: ResolverContext | undefined,
  nameLogText: (name: string) => string,
  versionOut?: { version?: string },
  // Send only `VersionId`: a version that lost the token's stage refuses a request naming both.
  pinVersion?: string
): Promise<string> {
  const parts = secretsManagerReferenceParts(inner);
  const { secretId, jsonKey } = parts;
  let { versionStage, versionId } = parts;
  const writtenTo =
    pinVersion === undefined ? await writtenVersionReadBy(resolver, inner) : undefined;
  const written = writtenTo?.versionId;
  const pinned = pinVersion ?? written;

  if (pinned !== undefined) {
    versionStage = '';
    versionId = pinned;
  } else if (!versionStage) {
    versionStage = 'AWSCURRENT';
  }

  if (!secretId) {
    throw markNonRetryable(new Error('Dynamic reference: secretsmanager SECRET_ID is required'));
  }

  // Mask each raw value, not the finished message: only whole-value masking catches secrets under
  // the needle floor.
  const loggedSecretId = logOperand(resolver, nameLogText(secretId), context, { render: 'plain' });
  const loggedJsonKey = logOperand(resolver, nameLogText(jsonKey), context, { render: 'plain' });

  resolver.logger.debug(
    `Resolving dynamic reference: secretsmanager:${loggedSecretId}:SecretString:${loggedJsonKey}:` +
      `${logOperand(resolver, nameLogText(versionStage), context, { render: 'plain' })}:` +
      `${logOperand(resolver, nameLogText(versionId), context, { render: 'plain' })}`
  );

  const client = resolver.clients.clientsForRegion(resolver.explicitRegion).secretsManager;

  const command = new GetSecretValueCommand({
    SecretId: secretId,
    ...(versionStage && versionStage !== '' && { VersionStage: versionStage }),
    ...(versionId && versionId !== '' && { VersionId: versionId }),
  });

  const response = await sendWithThrottleRetry(
    resolver,
    () =>
      readWrittenVersion(() => client.send(command), written !== undefined).catch(
        async (error: unknown) => {
          // Matched by name or partial ARN, it may be another secret, which never held this version.
          if (writtenTo === undefined || writtenTo.arn === secretId) throw error;
          if ((error as { name?: unknown } | null)?.name !== 'ResourceNotFoundException')
            throw error;
          const current = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
          if (typeof current.ARN === 'string' && current.ARN !== writtenTo.arn) return current;
          throw error;
        }
      ),
    `secretsmanager:${loggedSecretId}`,
    namedRequestMasks(
      resolver,
      [
        [secretId, loggedSecretId],
        [
          versionStage,
          logOperand(resolver, nameLogText(versionStage), context, { render: 'plain' }),
        ],
        [versionId, logOperand(resolver, nameLogText(versionId), context, { render: 'plain' })],
      ],
      context
    )
  ).catch((error: unknown) => {
    if (!isMissingAnswer(error)) throw error;
    const answer = error instanceof Error ? error.message : '';
    // Mark: a delete path would read a user-chosen name such as `not found` as already deleted.
    if (written !== undefined) {
      throw markNonRetryable(
        new Error(
          `Dynamic reference: the version of secret ${quotedRender(loggedSecretId, "'")} that ` +
            `cdkd just wrote is still not readable${missingWhere(resolver)}, so cdkd did not ` +
            `send an older value. Run the command again: it then reads the secret's current ` +
            `version. AWS answered: ${answer}`,
          { cause: error }
        )
      );
    }
    throw markNonRetryable(
      new Error(
        `Dynamic reference: secret ${quotedRender(loggedSecretId, "'")}, or the version the ` +
          `reference asks for, is missing${missingWhere(resolver)}. Create it there, or fix the ` +
          `{{resolve:secretsmanager:...}} reference. AWS answered: ${answer}`,
        { cause: error }
      )
    );
  });
  const secretString = response.SecretString;
  if (versionOut !== undefined && typeof response.VersionId === 'string') {
    versionOut.version = response.VersionId;
  }

  if (!secretString) {
    throw markNonRetryable(
      new Error(
        `Dynamic reference: secret ${quotedRender(loggedSecretId, "'")} does not contain a SecretString value`
      )
    );
  }

  if (jsonKey) {
    try {
      const parsed = JSON.parse(secretString) as Record<string, unknown>;
      // `Object.hasOwn`: `jsonKey` is user text, and `constructor` would resolve to function
      // source.
      const keyValue = Object.hasOwn(parsed, jsonKey) ? parsed[jsonKey] : undefined;
      if (keyValue === undefined) {
        throw markNonRetryable(
          new Error(
            `Dynamic reference: key ${quotedRender(loggedJsonKey, "'")} not found in secret ${quotedRender(loggedSecretId, "'")}`
          )
        );
      }
      return stringifyValue(keyValue);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw markNonRetryable(
          new Error(
            `Dynamic reference: secret ${quotedRender(loggedSecretId, "'")} is not valid JSON but JSON_KEY ${quotedRender(loggedJsonKey, "'")} was specified`
          )
        );
      }
      throw error;
    }
  }

  return secretString;
}

function isMissingAnswer(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return (
    name === 'ParameterNotFound' ||
    name === 'ParameterVersionNotFound' ||
    name === 'ResourceNotFoundException'
  );
}

function missingWhere(resolver: IntrinsicFunctionResolver): string {
  const region = resolver.explicitRegionLogText ?? resolver.explicitRegion;
  return region === undefined ? '' : ` in region ${displaySafe(region, { asciiOnly: true })}`;
}

export async function sendWithThrottleRetry<T>(
  _resolver: IntrinsicFunctionResolver,
  operation: () => Promise<T>,
  label: string,
  masks: NamedRequestMasks
): Promise<T> {
  try {
    return await withRetry(operation, label, {
      maxRetries: MAX_DYNAMIC_REFERENCE_THROTTLE_RETRIES,
      isRetryable: (_message, error) => isThrottlingError(error),
      logger: masks.retryLogger,
      ...(dynamicReferenceRetryDelays.sleep ? { sleep: dynamicReferenceRetryDelays.sleep } : {}),
    });
  } catch (error) {
    throw masks.error(error);
  }
}

/** With `decrypt` false, a SecureString value is ciphertext: callers must discard it. */
export async function resolveSSMReference(
  resolver: IntrinsicFunctionResolver,
  parts: string[],
  decrypt: boolean,
  service: 'ssm' | 'ssm-secure',
  context: ResolverContext | undefined,
  nameLogText: (name: string) => string,
  pinVersion?: string
): Promise<{
  value: string;
  secure: boolean;
  type: string | undefined;
  version?: string;
}> {
  const namedParameter = parts.slice(1).join(':');
  const parameterName =
    pinVersion === undefined
      ? namedParameter
      : `${withoutSsmSelector(namedParameter)}:${pinVersion}`;

  if (!parameterName) {
    throw markNonRetryable(new Error(`Dynamic reference: ${service} PARAMETER_NAME is required`));
  }

  const loggedParameterName = logOperand(resolver, nameLogText(namedParameter), context, {
    render: 'plain',
  });

  resolver.logger.debug(
    `Resolving dynamic reference: ${service}:${loggedParameterName}${pinVersion === undefined ? '' : ` (version ${logOperand(resolver, String(pinVersion), context, { render: 'plain' })})`}`
  );

  // Must be region-bound: another region's `Type` can persist a SecureString in plaintext.
  const client = resolver.clients.clientsForRegion(resolver.explicitRegion).ssm;

  const command = new GetParameterCommand({
    Name: parameterName,
    WithDecryption: decrypt,
  });

  const response = await sendWithThrottleRetry(
    resolver,
    () => client.send(command),
    `${service}:${loggedParameterName}`,
    namedRequestMasks(resolver, [[parameterName, loggedParameterName]], context)
  ).catch((error: unknown) => {
    if (!isMissingAnswer(error)) throw error;
    // SSM answers with no message at all, so the name must be added here.
    throw markNonRetryable(
      new Error(
        `Dynamic reference: SSM parameter ${quotedRender(loggedParameterName, "'")}` +
          `${(error as Error).name === 'ParameterVersionNotFound' ? ', or the version the reference asks for,' : ''} is ` +
          `missing${missingWhere(resolver)}. Create it there, or fix the ` +
          `{{resolve:${service}:...}} reference.`,
        { cause: error }
      )
    );
  });
  const paramValue = response.Parameter?.Value;

  if (paramValue === undefined || paramValue === null) {
    throw markNonRetryable(
      new Error(
        `Dynamic reference: SSM parameter ${quotedRender(loggedParameterName, "'")} not found or has no value`
      )
    );
  }

  // Test for the PUBLIC types, not `SecureString`: an absent or new `Type` must fail closed as
  // secret.
  const paramType = response.Parameter?.Type;
  const secure = paramType !== 'String' && paramType !== 'StringList';
  if (
    secure &&
    paramType !== 'SecureString' &&
    !resolver.dynamicReferenceCache.warnedUnrecognizedSsmTypes.has(
      injectiveKey(namedParameter, String(paramType))
    )
  ) {
    resolver.dynamicReferenceCache.warnedUnrecognizedSsmTypes.add(
      injectiveKey(namedParameter, String(paramType))
    );
    const reported =
      paramType === undefined
        ? '(absent)'
        : quotedRender(displayMasked(resolver, String(paramType), context), "'");
    warnOncePerRun(
      resolver.logger,
      `SSM parameter ${quotedRender(loggedParameterName, "'")} reported an unrecognized Type ${reported} — treating ` +
        `its value as a secret, so cdkd will persist the {{resolve:${service}:...}} expression rather ` +
        `than the resolved value. Declare the parameter as String / StringList if it is ` +
        `public config.`
    );
  }
  const paramVersion = response.Parameter?.Version;
  return {
    value: paramValue,
    secure,
    type: paramType,
    ...(typeof paramVersion === 'number' &&
      Number.isSafeInteger(paramVersion) && { version: String(paramVersion) }),
  };
}

export function withoutSsmSelector(parameterName: string): string {
  const arnName = parameterName.startsWith('arn:') ? parameterName.indexOf(':parameter/') : -1;
  const nameStart = arnName < 0 ? 0 : arnName + ':parameter/'.length;
  const selector = parameterName.indexOf(':', nameStart);
  return selector < 0 ? parameterName : parameterName.slice(0, selector);
}
