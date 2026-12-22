import { randomUUID } from 'node:crypto';
import { getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { displaySafe, safeMsg, truncateCodePoints } from '../../utils/display-safe.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { isThrottlingError, isTransientServerError } from '../../deployment/retryable-errors.js';
import { resolvedPerTypeResourceTimeoutMs } from '../resource-timeout-registry.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import {
  classifyHandleUrl,
  evaluateSignals,
  WaitConditionSignalStore,
  type WaitConditionSignal,
} from '../wait-condition-signal-store.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

const TYPE = 'AWS::CloudFormation::WaitCondition';

export const MAX_WAIT_CONDITION_TIMEOUT_SECONDS = 43200;

const INITIAL_POLL_INTERVAL_MS = 2000;
const MAX_POLL_INTERVAL_MS = 10000;

const REASON_DISPLAY_CAP = 512;

interface WaitSpec {
  handle: string;
  count: number;
  timeoutSeconds: number;
}

export class WaitConditionProvider implements ResourceProvider {
  private logger = getLogger().child('WaitConditionProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::CloudFormation::WaitCondition', new Set<string>(['Handle', 'Count', 'Timeout'])],
  ]);

  protected now = (): number => Date.now();
  protected sleep = (ms: number): Promise<void> => deadlineSleep(ms);

  private readonly signals: WaitConditionSignalStore;

  constructor(signals: WaitConditionSignalStore = new WaitConditionSignalStore()) {
    this.signals = signals;
  }

  getMinResourceTimeoutMs(): number {
    return (MAX_WAIT_CONDITION_TIMEOUT_SECONDS + 300) * 1000;
  }

  async create(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>
  ): Promise<ResourceCreateResult> {
    const physicalId = `cdkd-wait-condition-${logicalId}-${randomUUID()}`;
    // The CreationPolicy form (no Handle) is waited on by the deploy engine, not polled here.
    if (properties['Handle'] === undefined || properties['Handle'] === null) {
      return { physicalId, attributes: { Data: '{}' } };
    }
    const spec = this.createPreflight(logicalId, properties)!;
    const data = await this.waitForSignals(logicalId, spec);
    return { physicalId, attributes: { Data: JSON.stringify(data) } };
  }

  refuseCreate(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>
  ): void {
    this.createPreflight(logicalId, properties);
  }

  private createPreflight(
    logicalId: string,
    properties: Record<string, unknown>
  ): WaitSpec | undefined {
    if (properties['Handle'] === undefined || properties['Handle'] === null) return undefined;
    const spec = this.readSpec(logicalId, properties);
    this.signalKeyOf(logicalId, spec);
    return spec;
  }

  /**
   * Rollback replay and `drift --revert` must not wait again: the recorded handle may be gone or
   * have a new URL.
   */
  async update(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
      this.logger.debug(
        safeMsg`WaitCondition ${logicalId}: restoring a recorded wait, not waiting`
      );
      return { physicalId, wasReplaced: false };
    }
    const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
    const changed =
      differs(properties['Handle'], previousProperties['Handle']) ||
      differs(properties['Count'], previousProperties['Count']) ||
      differs(properties['Timeout'], previousProperties['Timeout']);
    if (!changed) return { physicalId, wasReplaced: false };
    const spec = this.readSpec(logicalId, properties);
    const data = await this.waitForSignals(logicalId, spec);
    return { physicalId, wasReplaced: false, attributes: { Data: JSON.stringify(data) } };
  }

  async delete(logicalId: string, _physicalId: string, _resourceType: string): Promise<void> {
    this.logger.debug(safeMsg`No-op delete for WaitCondition ${logicalId}`);
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    throw new ProvisioningError(
      `AWS::CloudFormation::WaitCondition attribute ${attributeName} can only be read from the value recorded when the wait completed`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return [];
  }

  async readCurrentState(): Promise<Record<string, unknown>> {
    return {};
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId === undefined) return null;
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }

  private refuse(logicalId: string, message: string): never {
    throw markNonRetryable(new ProvisioningError(message, TYPE, logicalId));
  }

  private readSpec(logicalId: string, properties: Record<string, unknown>): WaitSpec {
    const handle = properties['Handle'];
    if (handle === undefined || handle === null) {
      this.refuse(
        logicalId,
        `WaitCondition ${logicalId} has no Handle. cdkd supports only the handle form ` +
          `(a WaitConditionHandle whose URL is signalled); a CreationPolicy-signalled wait ` +
          `condition is not supported.`
      );
    }
    if (typeof handle !== 'string') {
      this.refuse(logicalId, `WaitCondition ${logicalId}: Handle must resolve to a string.`);
    }

    const timeoutSeconds = integerOf(properties['Timeout']);
    if (
      timeoutSeconds === undefined ||
      timeoutSeconds < 1 ||
      timeoutSeconds > MAX_WAIT_CONDITION_TIMEOUT_SECONDS
    ) {
      this.refuse(
        logicalId,
        `WaitCondition ${logicalId}: Timeout must be a whole number of seconds from 1 to ` +
          `${MAX_WAIT_CONDITION_TIMEOUT_SECONDS}.`
      );
    }

    const rawCount = properties['Count'];
    const count = rawCount === undefined || rawCount === null ? 1 : integerOf(rawCount);
    if (count === undefined || count < 1) {
      this.refuse(
        logicalId,
        `WaitCondition ${logicalId}: Count must be a whole number of at least 1.`
      );
    }
    return { handle, count, timeoutSeconds };
  }

  private signalKeyOf(logicalId: string, spec: WaitSpec): string {
    const verdict = classifyHandleUrl(spec.handle, this.signals.requireBucket());
    if (verdict.kind === 'legacy') {
      this.refuse(
        logicalId,
        `WaitCondition ${logicalId}: its Handle was created by a cdkd version that issued no ` +
          `signal URL. Give the WaitConditionHandle a new logical id (or remove it, deploy, and ` +
          `add it back) so cdkd issues one, then deploy again.`
      );
    }
    if (verdict.kind === 'foreign') {
      this.refuse(
        logicalId,
        `WaitCondition ${logicalId}: its Handle is not a signal URL cdkd issued for this state ` +
          `bucket (for example a CloudFormation-issued handle), so cdkd cannot read its signals. ` +
          `Give the WaitConditionHandle a new logical id so cdkd issues one.`
      );
    }
    return verdict.key;
  }

  private async waitForSignals(logicalId: string, spec: WaitSpec): Promise<Record<string, string>> {
    const key = this.signalKeyOf(logicalId, spec);

    // The engine only abandons the call on a per-type timeout, so the poll must stop at that cap
    // too.
    const perTypeCapMs = resolvedPerTypeResourceTimeoutMs(TYPE);
    const waitMs = Math.min(spec.timeoutSeconds * 1000, perTypeCapMs ?? Infinity);
    const deadline = this.now() + waitMs;
    const maxVersions = spec.count * 10 + 100;
    const seen = new Map<string, WaitConditionSignal | null>();
    const watch = startInterruptWatch(`WaitCondition ${logicalId}`);
    let interval = INITIAL_POLL_INTERVAL_MS;
    let received = 0;
    this.logger.info(
      safeMsg`Waiting for ${spec.count} signal(s) on WaitCondition ${logicalId} (timeout ${spec.timeoutSeconds}s)`
    );
    try {
      for (;;) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        let signals: WaitConditionSignal[] | undefined;
        try {
          signals = await this.signals.readSignals(key, seen, maxVersions);
        } catch (error) {
          const name = error instanceof Error ? error.name : 'unknown error';
          if (!isTransientReadFailure(error)) {
            throw markNonRetryable(
              new ProvisioningError(
                safeMsg`WaitCondition ${logicalId} could not read its signals from the cdkd state bucket (${name}).`,
                TYPE,
                logicalId,
                undefined,
                error instanceof Error ? error : undefined
              )
            );
          }
          this.logger.debug(safeMsg`WaitCondition ${logicalId} signal read failed: ${name}`);
        }
        if (signals !== undefined) {
          const result = evaluateSignals(signals, spec.count);
          if (result.state === 'succeeded') return result.data;
          if (result.state === 'failed') {
            const reason = bounded(result.signal.reason, REASON_DISPLAY_CAP);
            const from = bounded(result.signal.uniqueId, 128);
            this.refuse(
              logicalId,
              `WaitCondition ${logicalId} received a FAILURE signal` +
                (from !== '' ? ` from ${from}` : '') +
                (reason !== '' ? `: ${reason}` : '')
            );
          }
          received = result.successes;
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          this.refuse(
            logicalId,
            `WaitCondition ${logicalId} timed out after ${Math.round(waitMs / 1000)}s with ` +
              `${received} of ${spec.count} SUCCESS signal(s) received.`
          );
        }
        await this.sleep(Math.min(interval, remaining));
        interval = Math.min(Math.ceil(interval * 1.5), MAX_POLL_INTERVAL_MS);
      }
    } finally {
      watch.dispose();
    }
  }
}

const TRANSIENT_READ_ERROR_NAMES = new Set([
  'NoSuchKey',
  'NoSuchVersion',
  'RequestTimeout',
  'TimeoutError',
  'NetworkingError',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

function isTransientReadFailure(error: unknown): boolean {
  if (isThrottlingError(error) || isTransientServerError(error)) return true;
  const e = error as { name?: unknown; code?: unknown } | null;
  return (
    (typeof e?.name === 'string' && TRANSIENT_READ_ERROR_NAMES.has(e.name)) ||
    (typeof e?.code === 'string' && TRANSIENT_READ_ERROR_NAMES.has(e.code))
  );
}

/** Signal fields are written by whoever holds the URL: sanitize and cap before display. */
function bounded(value: string, cap: number): string {
  const { text, truncated } = truncateCodePoints(displaySafe(value), cap);
  return truncated ? `${text}...` : text;
}

function integerOf(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\s*\d+\s*$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
