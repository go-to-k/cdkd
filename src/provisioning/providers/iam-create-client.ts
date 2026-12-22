import { IAMClient } from '@aws-sdk/client-iam';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { IAM_MAX_ATTEMPTS } from '../../utils/iam-max-attempts.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';

/**
 * IAM creates have no idempotency token: an SDK retry of a 5xx can collide with itself or mint a
 * second access key.
 */
export class IamCreateClientCache {
  private client: Promise<IAMClient> | undefined;
  private readonly shared: () => IAMClient;

  constructor(shared: () => IAMClient) {
    this.shared = shared;
  }

  get(): Promise<IAMClient> {
    const shared = this.shared();
    if (!(shared instanceof IAMClient)) return Promise.resolve(shared);
    this.client ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new IAMClient({ ...ambientClientDefaults(), region, maxAttempts: IAM_MAX_ATTEMPTS })
        ),
      (error: unknown) => {
        this.client = undefined;
        throw error;
      }
    );
    return this.client;
  }
}
