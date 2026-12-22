import { DescribeSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { DeleteContext } from '../region-check.js';
import {
  createMaskedLogSinks,
  isSecretDerivedValue,
  withDerivedNameMasks,
  MASK_WALK_DEPTH_CAP_MARKER,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { create, createPreflight } from './secretsmanager-secret/create.js';
import { update } from './secretsmanager-secret/update.js';
import { deleteImpl, replicaRegionsBlockingDelete } from './secretsmanager-secret/delete.js';
import {
  retainPreviousGenerateBlock,
  changedSecretValue,
  asPersisted,
  generateSecretString,
} from './secretsmanager-secret/secret-value.js';
import {
  readCurrentState,
  importImpl,
  settleSecretTags,
} from './secretsmanager-secret/read-state.js';
import { TAGS_BASELINE_REREAD_DELAYS_MS } from '../tags-own-write-baseline.js';

export class SecretsManagerSecretProvider implements ResourceProvider {
  smClient: SecretsManagerClient;
  logger: ConsoleLogger = getLogger().child('SecretsManagerSecretProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SecretsManager::Secret',
      new Set([
        'Name',
        'GenerateSecretString',
        'SecretString',
        'Description',
        'KmsKeyId',
        'Tags',
        'ReplicaRegions',
        'Type',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.smClient = awsClients.secretsManager;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  /**
   * AWS error text is persisted and can name role ARNs: keep it out of messages. `build` runs
   * twice (no side effects) and must pass `error` as cause.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError,
    relayCollision = false
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const relay = relayCollision ? relayedNameCollision(failure.detail) : '';
    const wrapped = build(`${mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  /** Built per call, never cached: the provider is a singleton serving concurrent resources. */
  operationSinks(
    maskSecrets: MaskerFn | undefined,
    pairs: ReadonlyArray<readonly [raw: unknown, name: unknown]>
  ): MaskedLogSinks {
    const logger = this.logger;
    const base = createMaskedLogSinks(logger, maskSecrets);
    const SELF_NEEDLE_MIN_LENGTH = 3;
    // Secrets Manager appends a 6-character suffix to the name in a secret ARN.
    const arnName = (text: string): string | undefined =>
      /^arn:[^:]+:secretsmanager:[^:]*:[^:]*:secret:(.+)-[A-Za-z0-9]{6}$/.exec(text)?.[1];
    const secretNames = new Set<string>();
    const needlePairs: Array<readonly [unknown, string]> = [];
    for (const [raw, name] of pairs) {
      if (typeof name !== 'string' || name === '') continue;
      if (!isSecretDerivedValue(raw, base.mask)) continue;
      const embedded = arnName(name);
      for (const spelling of embedded === undefined ? [name] : [name, embedded]) {
        secretNames.add(spelling);
        needlePairs.push([
          raw,
          spelling.length >= SELF_NEEDLE_MIN_LENGTH ? spelling : `:secret:${spelling}-`,
        ]);
      }
    }
    if (secretNames.size === 0) return base;
    const needled = withDerivedNameMasks(logger, base, needlePairs);
    const mask: MaskerFn = (text: string) =>
      secretNames.has(text) || secretNames.has(arnName(text) ?? '')
        ? MASK_WALK_DEPTH_CAP_MARKER
        : needled.mask(text);
    return {
      mask,
      value: (value: unknown) => mask(String(value)),
      debug: (message: string) => logger.debug(mask(message)),
      warn: (message: string) => logger.warn(mask(message)),
    };
  }

  replicaRegionsBlockingDelete(error: unknown, physicalId: string): Promise<string[] | undefined> {
    return replicaRegionsBlockingDelete.call(this, error, physicalId);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  retainPreviousGenerateBlock(
    logicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Record<string, unknown> {
    return retainPreviousGenerateBlock.call(this, logicalId, properties, previousProperties);
  }

  changedSecretValue(
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    stateBorneDesired: boolean,
    warn: (message: string) => void
  ): { value: string | undefined; skippedGenerate: boolean } {
    return changedSecretValue.call(this, properties, previousProperties, stateBorneDesired, warn);
  }

  asPersisted<T>(bag: T): T {
    return (asPersisted<T>).call(this, bag);
  }

  generateSecretString(
    config: Record<string, unknown>,
    options?: { onUnusable?: (message: string) => void }
  ): string | undefined {
    return generateSecretString.call(this, config, options);
  }

  getDriftReadbackKeys(): string[] {
    return ['Description', 'KmsKeyId', 'Name', 'ReplicaRegions', 'Tags', 'Type'];
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties, context);
  }

  tagsBaselineRereadDelaysMs: readonly number[] = TAGS_BASELINE_REREAD_DELAYS_MS;

  settleSecretTags(
    ...args: Parameters<typeof settleSecretTags>
  ): ReturnType<typeof settleSecretTags> {
    return settleSecretTags.call(this, ...args);
  }

  /** Never call GetSecretValue for drift: it would surface plaintext. */
  getDriftUnknownPaths(): string[] {
    return ['SecretString', 'GenerateSecretString'];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  /** A secret scheduled for deletion still exists (restorable, name held), so it reads false. */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::SecretsManager::Secret') return undefined;
    if (!arnInRegion(physicalId, 'secretsmanager', context.expectedRegion, /^secret:[^:]+$/)) {
      return undefined;
    }
    return readAbsenceInRegion(
      this.smClient,
      context.expectedRegion,
      async () => {
        const { ARN } = await this.smClient.send(
          new DescribeSecretCommand({ SecretId: physicalId })
        );
        return ARN === undefined || ARN === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }
}
