import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { markNotGone } from '../../not-gone.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { relayedIndexBusyDelete } from '../../dynamodb-index-busy-delete.js';
import { DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS } from '../dynamodb-delete-budget.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import {
  ambientClientDefaults,
  clientDefaultsFor,
} from '../../../utils/ambient-client-defaults.js';
import { relayedEncryptionChangeLimit } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * `CreateTable` has no idempotency token, so an SDK replay of a 5xx can collide with its own
 * table. Keep region and credentials shared.
 */
export function getCreateClient(this: DynamoDBGlobalTableProvider): Promise<DynamoDBClient> {
  this.createClient ??= this.dynamoDBClient.config.region().then(
    (region) =>
      withoutServerErrorRetries(
        new DynamoDBClient({ ...clientDefaultsFor(this.credentialConfig), region })
      ),
    (error: unknown) => {
      this.createClient = undefined;
      throw error;
    }
  );
  return this.createClient;
}

export function getMinResourceTimeoutMs(this: DynamoDBGlobalTableProvider): number {
  return DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS;
}

export function getRegionalClient(
  this: DynamoDBGlobalTableProvider,
  region: string
): DynamoDBClient {
  const cached = this.regionalClientCache.get(region);
  if (cached) return cached;
  const client = new DynamoDBClient({ ...ambientClientDefaults(), region });
  this.regionalClientCache.set(region, client);
  return client;
}

export function getRegionalAutoScalingClient(
  this: DynamoDBGlobalTableProvider,
  region: string
): ApplicationAutoScalingClient {
  const cached = this.regionalAutoScalingClientCache.get(region);
  if (cached) return cached;
  const client = new ApplicationAutoScalingClient({ ...ambientClientDefaults(), region });
  this.regionalAutoScalingClientCache.set(region, client);
  return client;
}

export async function getLocalAutoScalingClient(
  this: DynamoDBGlobalTableProvider
): Promise<ApplicationAutoScalingClient> {
  if (this.localAutoScalingClient) return this.localAutoScalingClient;
  const region = (await this.dynamoDBClient.config.region()) ?? '';
  this.localAutoScalingClient = new ApplicationAutoScalingClient({
    ...ambientClientDefaults(),
    region,
  });
  return this.localAutoScalingClient;
}

export function replicaArnForRegion(
  this: DynamoDBGlobalTableProvider,
  localTableArn: string,
  targetRegion: string
): string | undefined {
  const segments = localTableArn.split(':');
  if (segments.length < 6) return undefined;
  segments[3] = targetRegion;
  return segments.join(':');
}

/**
 * Masks secret-derived names, which ids and ARNs embed. Build per call, never cache: the provider
 * serves concurrent resources.
 */
export function operationSinks(
  this: DynamoDBGlobalTableProvider,
  context: CreateContext | UpdateContext | undefined,
  pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
): MaskedLogSinks {
  return withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    pairs
  );
}

/**
 * Thrown messages are persisted and AWS text can name role ARNs: throw only the class. `build`
 * runs twice; keep it side-effect-free.
 */
export function wrapMaskedError(
  this: DynamoDBGlobalTableProvider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError,
  indexNoun?: string
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
  log.debug(build(log.mask(failure.detail)).message);
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(
    `${log.mask(failure.summary)}${relay}${relayedIndexBusyDelete(failure.detail, indexNoun)}` +
      relayedEncryptionChangeLimit(failure.detail)
  );
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function cleanupFailureText(
  this: DynamoDBGlobalTableProvider,
  log: MaskedLogSinks,
  head: string,
  error: unknown
): string {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return `${log.mask(failure.detail)}.`;
  log.debug(`${head}${log.mask(failure.detail)}`);
  return log.mask(failure.summary);
}

/**
 * Delete classifiers read `NotFound` in a message as "already deleted", so another object's
 * not-found must be marked `markNotGone`.
 */
export function wrapDeleteError(
  this: DynamoDBGlobalTableProvider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError,
  indexNoun?: string
): ProvisioningError {
  const thrown = this.wrapMaskedError(log, error, build, indexNoun);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export async function autoScalingClientForRegion(
  this: DynamoDBGlobalTableProvider,
  region: string,
  localRegion: string
): Promise<ApplicationAutoScalingClient> {
  return region === localRegion
    ? await this.getLocalAutoScalingClient()
    : this.getRegionalAutoScalingClient(region);
}

export function kmsClientFor(this: DynamoDBGlobalTableProvider, region: string): KMSClient {
  let client = this.kmsClientCache.get(region);
  if (client === undefined) {
    client = new KMSClient({ ...clientDefaultsFor(this.credentialConfig), region });
    this.kmsClientCache.set(region, client);
  }
  return client;
}

export function kmsKeyManager(
  this: DynamoDBGlobalTableProvider,
  arn: string
): Promise<string | undefined> {
  const cached = this.kmsKeyManagerCache.get(arn);
  if (cached !== undefined) return cached;
  const region = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):/.exec(arn)?.[1];
  const lookup =
    region === undefined
      ? Promise.resolve(undefined)
      : this.kmsClientFor(region)
          .send(new DescribeKeyCommand({ KeyId: arn }))
          .then(
            (out) => out.KeyMetadata?.KeyManager,
            (err: unknown) => {
              this.logger.debug(
                `Could not read the KMS key manager for a replica key: ${describeAwsFailure(err).summary}`
              );
              return undefined;
            }
          );
  this.kmsKeyManagerCache.set(arn, lookup);
  return lookup;
}
