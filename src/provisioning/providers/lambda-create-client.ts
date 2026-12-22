import { LambdaClient } from '@aws-sdk/client-lambda';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';

/**
 * These creates lack idempotency tokens: an SDK replay of a 5xx hides a collision with our own
 * resource, so let the engine retry.
 */
export class LambdaCreateClientCache {
  private client: Promise<LambdaClient> | undefined;
  private readonly shared: () => LambdaClient;

  constructor(shared: () => LambdaClient) {
    this.shared = shared;
  }

  get(): Promise<LambdaClient> {
    const shared = this.shared();
    if (!(shared instanceof LambdaClient)) return Promise.resolve(shared);
    this.client ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(new LambdaClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.client = undefined;
        throw error;
      }
    );
    return this.client;
  }
}
