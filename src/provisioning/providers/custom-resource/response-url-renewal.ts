import { GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import type { S3Client } from '@aws-sdk/client-s3';
import type { CustomResourceProvider } from '../custom-resource-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import type { WaiterExecution } from './waiter-execution.js';

export const RESPONSE_URL_EXPIRES_IN_SECONDS = 7200;

/** Must stay under the SDK's 5 minute refresh window, or the new URL gets the old credentials. */
export const RESPONSE_URL_RENEWAL_LEAD_MS = 2 * 60_000;

/** Set by the CDK provider framework on its onEvent function when it has an isCompleteHandler. */
const WAITER_STATE_MACHINE_ENV = 'WAITER_STATE_MACHINE_ARN';

/** Renewal is due at once, yet the URL never counts as expired. */
export const UNKNOWN_EXPIRY = 0;

/** A SigV4 URL dies with the temporary credentials that signed it. Read this BEFORE signing. */
export async function responseUrlExpiresAt(client: S3Client): Promise<number> {
  const limit = Date.now() + RESPONSE_URL_EXPIRES_IN_SECONDS * 1000;
  try {
    const provider = (client as { config?: { credentials?: unknown } }).config?.credentials;
    if (typeof provider !== 'function') return limit;
    const { expiration } = (await (provider as () => Promise<unknown>)()) as {
      expiration?: unknown;
    };
    return expiration instanceof Date ? Math.min(limit, expiration.getTime()) : limit;
  } catch {
    return UNKNOWN_EXPIRY;
  }
}

class NotAWaitingProviderError extends Error {}

/** Ctrl-C or the wait's own timeout: the response wait ends by itself. */
class InterruptedRenewal extends Error {}

export interface ResponseUrlLease {
  readonly serviceToken: string;
  readonly requestId: string;
  readonly responseKey: string;
  readonly expiresAt: number;
}

/**
 * The framework's waiter keeps the response URL in its execution input. Before the URL dies,
 * continue the wait in a new execution that holds a fresh URL for the same key.
 */
export class ResponseUrlRenewal {
  private expiresAt: number;
  private readonly sentAt = Date.now();
  private attempts = 0;
  private unavailable = false;
  /** Resent unchanged after an unclear failure: the same name and input start one execution. */
  private pending: { name: string; input: Record<string, unknown>; expiresAt: number } | undefined;
  private warned = false;
  private stateMachineArn: string | undefined;
  private execution: WaiterExecution | undefined;

  private readonly provider: CustomResourceProvider;
  private readonly logicalId: string;
  private readonly lease: ResponseUrlLease;

  constructor(provider: CustomResourceProvider, logicalId: string, lease: ResponseUrlLease) {
    this.provider = provider;
    this.logicalId = logicalId;
    this.lease = lease;
    this.expiresAt = lease.expiresAt;
  }

  get expired(): boolean {
    return this.expiresAt !== UNKNOWN_EXPIRY && Date.now() >= this.expiresAt;
  }

  async renewIfDue(waitEnded: () => boolean): Promise<void> {
    if (this.unavailable || Date.now() < this.expiresAt - RESPONSE_URL_RENEWAL_LEAD_MS) return;
    try {
      await this.renew(() => {
        throwIfDeadlineExpired();
        if (waitEnded()) throw new InterruptedRenewal();
      });
    } catch (error) {
      rethrowIfDeadlineStopped(error);
      if (error instanceof InterruptedRenewal) return;
      this.unavailable = error instanceof NotAWaitingProviderError;
      // That execution has closed: the same name can never start again.
      if ((error as { name?: unknown }).name === 'ExecutionAlreadyExists') this.pending = undefined;
      if (this.warned) return;
      this.warned = true;
      this.provider.logger.warn(
        safeMsg`Custom resource ${this.logicalId}: its response URL stops accepting an answer ${this.expiresAt === UNKNOWN_EXPIRY ? 'at an unknown time' : `at ${new Date(this.expiresAt).toISOString()}`}, and cdkd could not renew it: ${describeAwsFailure(error).summary} If the handler answers later than that, this operation waits until its timeout. Deploy with credentials that outlast it.`
      );
    }
  }

  private async renew(throwIfStopped: () => void): Promise<void> {
    const { provider, lease } = this;
    const expiresAt = await responseUrlExpiresAt(provider.s3Client);
    if (expiresAt <= this.expiresAt) {
      if (Date.now() < this.expiresAt) return;
      throw new Error('the deploy credentials were not refreshed.');
    }

    this.stateMachineArn ??= await this.readStateMachineArn();
    const waiter = await import('./waiter-execution.js');
    const client = waiter.waiterClient(this.stateMachineArn);
    try {
      this.execution ??= await waiter.findWaiterExecution(
        client,
        this.stateMachineArn,
        lease.requestId,
        this.sentAt,
        throwIfStopped
      );
      const current = this.execution;
      if (current === undefined) {
        throw new Error('no Step Functions execution of its provider carries this request.');
      }
      if (await waiter.hasAnswered(client, current)) return;

      if (
        this.pending === undefined ||
        Date.now() >= this.pending.expiresAt - RESPONSE_URL_RENEWAL_LEAD_MS
      ) {
        const ResponseURL = await provider.presignResponseURL(lease.responseKey);
        this.attempts += 1;
        this.pending = {
          name: `${lease.requestId}-r${this.attempts}`,
          input: { ...current.input, ResponseURL },
          expiresAt,
        };
      }
      throwIfStopped();
      // Start before stopping: a failed start must leave the old wait running.
      const next = await waiter.startWaiterExecution(
        client,
        this.stateMachineArn,
        this.pending.name,
        this.pending.input
      );
      this.execution = next;
      this.expiresAt = this.pending.expiresAt;
      this.pending = undefined;
      this.warned = false;
      provider.logger.debug(
        safeMsg`Custom resource ${this.logicalId}: renewed its response URL until ${new Date(this.expiresAt).toISOString()}`
      );
      const notStopped = (error: unknown): void => {
        rethrowIfDeadlineStopped(error);
        provider.logger.debug(
          safeMsg`Custom resource ${this.logicalId}: could not stop a waiter execution: ${describeAwsFailure(error).summary}`
        );
      };
      await waiter
        .stopWaiterExecution(client, current, 'cdkd renewed the response URL')
        .catch(notStopped);
      try {
        // It answered while its successor started: a second answer must not follow.
        if (await waiter.hasAnswered(client, current)) {
          await waiter.stopWaiterExecution(client, next, 'the wait already ended');
          this.execution = current;
        }
      } catch (error) {
        notStopped(error);
      }
    } finally {
      client.destroy();
    }
  }

  private async readStateMachineArn(): Promise<string> {
    if (this.provider.isSnsServiceToken(this.lease.serviceToken)) {
      throw new NotAWaitingProviderError('its handler is behind an SNS topic.');
    }
    const config = await this.provider.lambdaClient.send(
      new GetFunctionConfigurationCommand({ FunctionName: this.lease.serviceToken })
    );
    const arn = config.Environment?.Variables?.[WAITER_STATE_MACHINE_ENV];
    if (!arn) {
      throw new NotAWaitingProviderError(
        'its handler is not a CDK provider with an isCompleteHandler.'
      );
    }
    return arn;
  }
}
