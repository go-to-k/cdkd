import type { ReadCurrentStateContext } from '../../types/resource.js';
import { noteUnreadElement, noteUnreadKeys, unreadCause } from '../unread-keys.js';
import { withLiveSlotValue } from './parent-slot.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { targetIdsBeyond, withoutDrainingTargets } from './lattice-draining-targets.js';
import { underDeclaredKeys } from '../readback-key-aliases.js';
import { GetResourceCommand, type GetResourceCommandOutput } from '@aws-sdk/client-cloudcontrol';
import {
  getAccountInfo,
  type AwsAccountInfo,
} from '../../deployment/intrinsic-function-resolver.js';
import { AccountIdUnavailableError, ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../utils/json-parse-failure.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type { ResourceNotFound } from '../../types/resource.js';
import { IncompleteReadError, RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  type IncompleteReadEvidence,
  keysMissingFromIncompleteRead,
} from '../incomplete-cc-read.js';
import { maskCallerIdentity, describeJsonKeys } from './caller-identity.js';
import { writableAttributeNames } from '../read-only-properties.js';
import {
  type IdLogSink,
  isLiteralDeployOnlyKey,
  maskLeavesDeep,
  maskSentLeaves,
} from './id-log.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { withRetry } from '../../deployment/retry.js';
import { isThrottlingError } from '../../deployment/retryable-errors.js';
import { InterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { recordDetectedCcInstanceVolumes } from '../providers/ec2/instance-volume-identity.js';
import { overlayLiveDeleteOnTermination } from './ec2-instance-read.js';
import { deadlineSleep, enclosingDeadlineRemainingMs } from '../../deployment/resource-deadline.js';
import { isTransientReadFailure } from '../status-read-again.js';
import { withCurrentVersionMembers } from './versioned-read-members.js';

/** Never log the model body at warn: it can hold resolved secrets. Key names only. */
export function parseResourceModel(
  this: CloudControlProvider,
  resourceModel: string,
  log: IdLogSink = this.logger
): Record<string, unknown> {
  try {
    return JSON.parse(resourceModel) as Record<string, unknown>;
  } catch (error) {
    // At warn, log the error class, never its message: JSON.parse echoes the input, which can hold
    // secrets.
    const described = describeAwsFailure(error);
    log.warn(
      `Failed to parse resource model: ${described.redacted ? described.summary : error instanceof Error ? error.name : 'Error'}\n` +
        `Model shape: ${resourceModel.length} chars, ${describeJsonKeys(resourceModel)}`
    );
    // Skip when the id is withheld: V8 truncates its echo, and no needle matches a secret's
    // prefix.
    if (log.withheld !== true) {
      log.debug(`Resource model parse failure detail: ${displaySafe(described.detail)}`);
    }
    return {};
  }
}

/**
 * If the account id is unavailable, omit the attribute instead of throwing: the resource already
 * exists and would be orphaned. Other errors propagate.
 */
export async function accountInfoForSynthesizedArn(
  this: CloudControlProvider,
  resourceType: string,
  attributeName: string,
  physicalId: string,
  log: IdLogSink = this.logger
): Promise<AwsAccountInfo | undefined> {
  // Pass the client's region: AWS_REGION is process-wide and wrong for concurrent multi-region
  // stacks.
  const region = await this.cloudControlClient.config.region();
  try {
    return await getAccountInfo(region);
  } catch (error) {
    if (!(error instanceof AccountIdUnavailableError)) throw error;
    log.warn(
      `Not enriching ${resourceType} ${attributeName} for ${physicalId}: ${error.message} ` +
        `The resource itself is unaffected; the record heals on its next update.`
    );
    return undefined;
  }
}

export async function mergeSparseModelReadback(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  attributes: Record<string, unknown>,
  log: IdLogSink = this.logger
): Promise<Record<string, unknown>> {
  if (!this.isSparseAttributeMap(attributes, physicalId)) {
    return attributes;
  }
  // The record keeps what this read returns, so a throttle must not leave it without attributes.
  // The write already succeeded: an interrupt ends the retries, never the write's result.
  const outcome = await readCcResourceModelOutcome
    .call(this, resourceType, physicalId, log, {
      retryThrottles: true,
      reserveMs: AFTER_WRITE_RETRY_RESERVE_MS,
    })
    .catch((error: unknown) => {
      if (error instanceof InterruptedWaitError) return undefined;
      throw error;
    });
  if (outcome === undefined || !('model' in outcome)) {
    return attributes;
  }
  const { model } = outcome;
  log.debug(
    `Merged CC GetResource read-back over sparse ${resourceType} attributes for ${physicalId}`
  );
  return { ...attributes, ...model };
}

export function isSparseAttributeMap(
  this: CloudControlProvider,
  attributes: Record<string, unknown>,
  physicalId: string
): boolean {
  const values = Object.values(attributes);
  if (values.length === 0) {
    return true;
  }
  const identifierEchoes = new Set(physicalId.split('|'));
  identifierEchoes.add(physicalId);
  return values.every((value) => typeof value === 'string' && identifierEchoes.has(value));
}

export async function readCcResourceModel(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  log: IdLogSink = this.logger
): Promise<Record<string, unknown> | undefined> {
  const outcome = await readCcResourceModelOutcome.call(this, resourceType, physicalId, log);
  return 'model' in outcome ? outcome.model : undefined;
}

/** `failure` carries the error class only: a message may echo a withheld identifier. */
export type CcModelReadOutcome =
  | { model: Record<string, unknown> }
  | {
      failure: string;
      transient: boolean;
      /** AWS did not answer for now: throttled, a server error or a lost connection. */
      unanswered?: boolean;
      mentions?: (text: string) => boolean;
    };

const MODEL_READ_MAX_THROTTLE_RETRIES = 4;

/**
 * Above the longest single backoff (8 s): a resource deadline that expires inside one would drop
 * the id of a resource that was just created.
 */
const AFTER_WRITE_RETRY_RESERVE_MS = 15_000;

export const ccModelReadRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

export async function readCcResourceModelOutcome(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  log: IdLogSink = this.logger,
  options: {
    retryThrottles?: boolean;
    reserveMs?: number;
    evidence?: (IncompleteReadEvidence & { logicalId: string }) | undefined;
  } = {}
): Promise<CcModelReadOutcome> {
  try {
    const send = (abortSignal?: AbortSignal): Promise<GetResourceCommandOutput> => {
      const command = new GetResourceCommand({
        TypeName: resourceType,
        Identifier: physicalId,
      });
      return abortSignal === undefined
        ? this.cloudControlClient.send(command)
        : this.cloudControlClient.send(command, { abortSignal });
    };
    const response =
      options.retryThrottles === true
        ? await sendRetryingThrottles(send, options.reserveMs)
        : await send();
    const raw = response.ResourceDescription?.Properties;
    if (typeof raw !== 'string' || raw.length === 0) {
      return { failure: 'GetResource returned no model', transient: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (parseError) {
      // V8 truncates its echo, so a withheld id's prefix could print unmatched.
      const detail =
        log.withheld === true
          ? describeJsonParseFailure(parseError, utf8ByteLength(raw))
          : displaySafe(describeAwsFailure(parseError).detail);
      log.debug(`Failed to read CC model for ${resourceType} ${physicalId}: ${detail}`);
      return { failure: 'GetResource returned a model that is not JSON', transient: false };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { failure: 'GetResource returned a model that is not an object', transient: false };
    }
    const model = withCurrentVersionMembers(resourceType, parsed as Record<string, unknown>);
    if (options.evidence !== undefined) {
      const missing = await keysMissingFromIncompleteRead(
        { logicalId: options.evidence.logicalId, physicalId, resourceType },
        model,
        options.evidence
      );
      if (missing.length > 0) {
        return {
          failure: `GetResource returned the identifier without ${missing.join(', ')}, as it does while AWS modifies the resource`,
          transient: false,
        };
      }
    }
    return { model };
  } catch (error) {
    if (error instanceof InterruptedWaitError) throw error;
    log.debug(
      `Failed to read CC model for ${resourceType} ${physicalId}: ${describeAwsFailure(error).detail}`
    );
    const name = (error as { name?: unknown } | null | undefined)?.name;
    return {
      failure: `GetResource failed (${typeof name === 'string' && name !== '' ? displayIdent(name) : 'unknown error'})`,
      transient: isThrottlingError(error),
      unanswered: isTransientReadFailure(error),
      mentions: (text) => error instanceof Error && error.message.includes(text),
    };
  }
}

async function sendRetryingThrottles<T>(
  send: (abortSignal?: AbortSignal) => Promise<T>,
  reserveMs = 0
): Promise<T> {
  const watch = startInterruptWatch('Cloud Control GetResource');
  let throttled: unknown;
  const sendWithinReserve = async (): Promise<T> => {
    const retrying = throttled !== undefined;
    if (retrying && watch.isInterrupted()) throw watch.onInterrupted();
    // The backoff itself may have used up the reserve.
    const remainingMs = enclosingDeadlineRemainingMs();
    if (retrying && remainingMs <= reserveMs) throw throttled;
    try {
      // A retry that stalls must end before the deadline does.
      return retrying && reserveMs > 0 && Number.isFinite(remainingMs)
        ? await send(AbortSignal.timeout(remainingMs - reserveMs / 2))
        : await send();
    } catch (error) {
      throttled = error;
      throw error;
    }
  };
  try {
    return await withRetry(sendWithinReserve, 'GetResource', {
      stopAtResourceDeadline: true,
      maxRetries: MODEL_READ_MAX_THROTTLE_RETRIES,
      isRetryable: (_message, error) =>
        isThrottlingError(error) && enclosingDeadlineRemainingMs() > reserveMs,
      isInterrupted: watch.isInterrupted,
      onInterrupted: watch.onInterrupted,
      ...(ccModelReadRetryDelays.sleep !== undefined && { sleep: ccModelReadRetryDelays.sleep }),
    });
  } finally {
    watch.dispose();
  }
}

export function handleError(
  this: CloudControlProvider,
  error: unknown,
  operation: string,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): never {
  const err = error as { name?: string; message?: string };
  // Mask the caller's ARN and account id: this message is persisted. `cause` keeps the raw error.
  const rawMessage = err.message || 'Unknown error';
  const awsMessage = maskCallerIdentity(rawMessage);
  if (!(error instanceof ProvisioningError) && awsMessage !== rawMessage) {
    this.logger.debug(
      `${operation} ${logicalId}: AWS error before caller-identity masking: ${displaySafe(rawMessage)}`
    );
  }

  // On UPDATE this means no update handler, not an unsupported type; keep the raw error as
  // `cause`, whose name callers read.
  if (operation === 'UPDATE' && err.name === 'UnsupportedActionException') {
    throw new ProvisioningError(
      `Resource type ${resourceType} has no update handler in Cloud Control API, so ${logicalId} ` +
        `cannot be updated in place: every change to it needs a replacement.\n` +
        `Error: ${awsMessage}`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }

  if (err.name === 'UnsupportedActionException' || err.name === 'TypeNotFoundException') {
    throw new ProvisioningError(
      `Resource type ${resourceType} is not supported by Cloud Control API and no SDK provider is registered.\n` +
        `Please report this issue at https://github.com/go-to-k/cdkd/issues so we can add SDK provider support.\n` +
        `Error: ${awsMessage}`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }

  if (error instanceof ProvisioningError) {
    throw error;
  }

  throw new ProvisioningError(
    `${operation} failed for ${logicalId}: ${awsMessage}`,
    resourceType,
    logicalId,
    physicalId,
    error instanceof Error ? error : undefined
  );
}

export function sleep(this: CloudControlProvider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}

export async function readCurrentState(
  this: CloudControlProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const response = await this.cloudControlClient.send(
      new GetResourceCommand({
        TypeName: resourceType,
        Identifier: physicalId,
      })
    );

    const raw = response.ResourceDescription?.Properties;
    if (typeof raw !== 'string' || raw.length === 0) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (parseError) {
      // V8's SyntaxError quotes the model (possibly plaintext secrets): debug only, no cause; keep
      // the thrown class SyntaxError.
      this.logger.debug(
        safeMsg`Cloud Control resource model for ${displayIdent(resourceType)} failed to parse: ${parseFailureDebugDetail(parseError)}`
      );
      throw new SyntaxError(
        `Cloud Control returned a resource model for ${displayIdent(resourceType)} that is not ` +
          `valid JSON: ${describeJsonParseFailure(parseError, utf8ByteLength(raw))}`
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }

    // DeleteOnTermination comes from EC2: Cloud Control's value lags by minutes.
    if (resourceType === 'AWS::EC2::Instance') {
      await overlayLiveDeleteOnTermination.call(
        this,
        physicalId,
        parsed as Record<string, unknown>,
        context
      );
      recordDetectedCcInstanceVolumes(physicalId, parsed as Record<string, unknown>);
    }
    // The capture after cdkd's own write skips the slot read: that write just set the slot.
    const held =
      context?.afterOwnWrite === true
        ? (parsed as Record<string, unknown>)
        : await withLiveSlotValue(
            resourceType,
            physicalId,
            parsed as Record<string, unknown>,
            () => this.cloudControlClient.config.region(),
            (property, permission, error) => {
              // Never the physical id: it can hold a value the template took from a secret.
              const line = safeMsg`${property} of ${logicalId} was not read (${unreadCause(error, permission)}), so it is not compared.`;
              if (context?.unreadKeys === undefined) this.logger.debug(line);
              else this.logger.warn(line);
              noteUnreadKeys(context, [property]);
            }
          );
    if (held === undefined) return RESOURCE_NOT_FOUND;
    const model = await withoutDrainingTargets(resourceType, held, {
      physicalId,
      region: () => this.cloudControlClient.config.region(),
      debug: (message) => this.logger.debug(message),
      notRead: (error) => {
        if (context?.driftBaseline === undefined || context.afterOwnWrite === true) return;
        // One of these may only be draining.
        const unread = targetIdsBeyond(parsed as Record<string, unknown>, context.driftBaseline);
        if (unread.length === 0) return;
        this.logger.warn(
          safeMsg`The target states of ${physicalId} were not read (${unreadCause(error, 'vpc-lattice:ListTargets')}), so a target the record does not hold is not compared.`
        );
        for (const id of unread) noteUnreadElement(context, 'Targets', 'Id', id);
      },
    });
    const answer = underDeclaredKeys(
      resourceType,
      properties,
      withCurrentVersionMembers(resourceType, model)
    );
    // Without a context the caller asks only whether the resource exists, which this does answer.
    if (context !== undefined) {
      const missing = await keysMissingFromIncompleteRead(
        { logicalId, physicalId, resourceType },
        answer,
        {
          baseline: context.previousBaseline ?? context.driftBaseline,
          baselineFromCloudControl: context.ccApiRead,
          properties,
          unreadKeys: context.unreadKeys,
        }
      );
      if (missing.length > 0) throw new IncompleteReadError(resourceType, missing);
    }
    return answer;
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ResourceNotFoundException') {
      return RESOURCE_NOT_FOUND;
    }
    throw error;
  }
}

/**
 * Return undefined on a region mismatch: a wrong-region not-found would read a live resource as
 * gone. Other errors must throw.
 */
export async function readResourceAbsence(
  this: CloudControlProvider,
  identifier: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  const expected = canonicalizeRegion(expectedRegion.trim());
  if (!expected) return undefined;
  const clientRegion = await this.ccClientRegion();
  if (clientRegion !== expected) return undefined;
  try {
    await this.cloudControlClient.send(
      new GetResourceCommand({ TypeName: resourceType, Identifier: identifier })
    );
    return false;
  } catch (error) {
    if ((error as { name?: string })?.name === 'ResourceNotFoundException') return true;
    throw error;
  }
}

/**
 * Mask, never drop: a missing key makes GetAtt fall back to the physical id. Without a schema only
 * the keys cdkd sent are known not to be read-only.
 */
export async function maskDeployedNonAttributeKeys(
  this: CloudControlProvider,
  attributes: Record<string, unknown>,
  modelKeys: readonly string[],
  resourceType: string,
  physicalId: string,
  attributeNamesLookup: Promise<ReadonlySet<string> | undefined>,
  desired: Record<string, unknown>,
  mask: MaskerFn,
  log: IdLogSink = this.logger
): Promise<Record<string, unknown>> {
  const safeType = displaySafe(resourceType, { asciiOnly: true });
  const certified = await attributeNamesLookup;
  if (certified === undefined) {
    log.debug(
      `Could not resolve the CloudFormation schema for ${safeType}; recording what its Cloud ` +
        `Control model holds beside the sent properties as is for ` +
        `${displaySafe(physicalId, { asciiOnly: true })}.`
    );
  }
  const attributeNames = certified ?? writableAttributeNames(resourceType);
  const narrowed = new Set(
    modelKeys.filter(
      (key) =>
        !attributeNames.has(key) &&
        (certified !== undefined || Object.hasOwn(desired, key)) &&
        !isLiteralDeployOnlyKey(resourceType, key, desired, mask)
    )
  );
  if (narrowed.size === 0) return attributes;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(attributes)) {
    Object.defineProperty(out, key, {
      value: !narrowed.has(key)
        ? value
        : certified !== undefined
          ? maskLeavesDeep(value)
          : maskSentLeaves(value, desired[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  log.debug(
    `Masked ${narrowed.size} non-attribute key(s) of the ${safeType} Cloud Control model for ` +
      `${displaySafe(physicalId, { asciiOnly: true })}: they are not Fn::GetAtt attributes of the type.`
  );
  return out;
}
