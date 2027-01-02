import { DescribeKeyCommand, KMSClient, type CreateKeyCommandInput } from '@aws-sdk/client-kms';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries, type AmbiguousCreateWindow } from './ambiguous-create.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { markRedactedCause, relayedNameCollision } from '../../deployment/retryable-errors.js';
import {
  createKey,
  regionArg,
  resumeKeyFromFailedAttempt,
  reportPossibleOrphanKeys,
} from './kms/key-create.js';
import {
  updateKey,
  liveKeyMatches,
  sendRotation,
  defaultKeyPolicy,
  applyTagDiff,
} from './kms/key-update.js';
import { deleteKey, deleteAlias } from './kms/delete.js';
import { createAlias, updateAlias } from './kms/alias.js';
import { createPreflight } from './kms/create-preflight.js';
import { readCurrentStateKey, readCurrentStateAlias, importImpl } from './kms/read-state.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';

export { resetKmsCreateRetryStateForTests } from './kms/shared.js';

export class KMSProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::KMS::Key']);
  client: KMSClient | undefined;
  createClient: KMSClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('KMSProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  /**
   * AWS error text is persisted and names ARNs, so only its class reaches `build`. `build` runs
   * twice: keep it side-effect free and pass `cause`.
   */
  wrapCaughtError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = mask ?? ((text: string) => text);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::KMS::Key',
      new Set([
        'Description',
        'KeyPolicy',
        'KeySpec',
        'KeyUsage',
        'EnableKeyRotation',
        'Tags',
        'Enabled',
        'MultiRegion',
        'PendingWindowInDays',
        'RotationPeriodInDays',
        'Origin',
        'BypassPolicyLockoutSafetyCheck',
      ]),
    ],
    ['AWS::KMS::Alias', new Set(['AliasName', 'TargetKeyId'])],
  ]);

  /**
   * CloudFormation resets a removed RotationPeriodInDays to 365; EnableKeyRotation alone would
   * keep the old period.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    ['AWS::KMS::Key', new Map<string, unknown>([['RotationPeriodInDays', 365]])],
  ]);

  getClient(): KMSClient {
    if (!this.client) {
      this.client = new KMSClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  /**
   * CreateKey and CreateAlias have no idempotency token: this client skips SDK retry on 5xx; other
   * calls keep full retry.
   */
  getCreateClient(): KMSClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new KMSClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    switch (resourceType) {
      case 'AWS::KMS::Key':
        return this.createKey(logicalId, resourceType, properties, context?.maskSecrets);
      case 'AWS::KMS::Alias':
        return this.createAlias(logicalId, resourceType, properties, context?.maskSecrets);
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId
        );
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // An alias id is a name and multi-region keys share ids, so a wrong-region client would act on
    // an unmanaged resource.
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    switch (resourceType) {
      case 'AWS::KMS::Key':
        return this.updateKey(
          logicalId,
          physicalId,
          resourceType,
          properties,
          _previousProperties,
          context
        );
      case 'AWS::KMS::Alias':
        return this.updateAlias(
          logicalId,
          physicalId,
          resourceType,
          properties,
          context?.maskSecrets
        );
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId,
          physicalId
        );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    switch (resourceType) {
      case 'AWS::KMS::Key':
        return this.deleteKey(logicalId, physicalId, resourceType, _properties, context);
      case 'AWS::KMS::Alias':
        return this.deleteAlias(logicalId, physicalId, resourceType, context);
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId,
          physicalId
        );
    }
  }

  createKey(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceCreateResult> {
    return createKey.call(this, logicalId, resourceType, properties, mask);
  }

  regionArg(
    aws: ReturnType<typeof pasteableAwsCommand>
  ): Promise<ReturnType<ReturnType<typeof pasteableAwsCommand>>> {
    return regionArg.call(this, aws);
  }

  resumeKeyFromFailedAttempt(
    logicalId: string,
    attemptKey: string,
    inputDigest: string
  ): Promise<{ keyId: string; keyArn: string } | 'superseded' | undefined> {
    return resumeKeyFromFailedAttempt.call(this, logicalId, attemptKey, inputDigest);
  }

  reportPossibleOrphanKeys(
    logicalId: string,
    input: CreateKeyCommandInput,
    window: AmbiguousCreateWindow
  ): Promise<void> {
    return reportPossibleOrphanKeys.call(this, logicalId, input, window);
  }

  updateKey(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    return updateKey.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  liveKeyMatches(
    physicalId: string,
    properties: Record<string, unknown>,
    changed: readonly string[],
    logicalId: string
  ): Promise<boolean> {
    return liveKeyMatches.call(this, physicalId, properties, changed, logicalId);
  }

  sendRotation(
    send: () => Promise<unknown>,
    justEnabled: boolean,
    resourceType: string,
    logicalId: string,
    physicalId: string
  ): Promise<void> {
    return sendRotation.call(this, send, justEnabled, resourceType, logicalId, physicalId);
  }

  defaultKeyPolicy(keyId: string): Promise<string> {
    return defaultKeyPolicy.call(this, keyId);
  }

  deleteKey(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteKey.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  applyTagDiff(
    keyId: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, keyId, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }

  createAlias(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceCreateResult> {
    return createAlias.call(this, logicalId, resourceType, properties, mask);
  }

  updateAlias(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceUpdateResult> {
    return updateAlias.call(this, logicalId, physicalId, resourceType, properties, mask);
  }

  deleteAlias(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteAlias.call(this, logicalId, physicalId, resourceType, context);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    switch (resourceType) {
      case 'AWS::KMS::Alias':
        return ALIAS_READBACK_KEYS;
      case 'AWS::KMS::Key':
        return KEY_READBACK_KEYS;
      default:
        return [];
    }
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    switch (resourceType) {
      case 'AWS::KMS::Key':
        return this.readCurrentStateKey(physicalId, properties, context, _logicalId);
      case 'AWS::KMS::Alias':
        return this.readCurrentStateAlias(physicalId);
      default:
        return undefined;
    }
  }

  readCurrentStateKey(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext,
    logicalId?: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateKey.call(this, physicalId, properties, context, logicalId);
  }

  getDriftUnknownPaths(resourceType: string): string[] {
    if (resourceType === 'AWS::KMS::Key') {
      return ['BypassPolicyLockoutSafetyCheck', 'PendingWindowInDays'];
    }
    return [];
  }

  readCurrentStateAlias(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateAlias.call(this, physicalId);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::KMS::Alias') return undefined;
    if (!/^alias\/[a-zA-Z0-9/_-]{1,250}$/.test(physicalId) || physicalId.startsWith('alias/aws/')) {
      return undefined;
    }
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { KeyMetadata } = await client.send(new DescribeKeyCommand({ KeyId: physicalId }));
        return KeyMetadata?.KeyId ? false : undefined;
      },
      (error) => errorNamed(error, 'NotFoundException')
    );
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}

const ALIAS_READBACK_KEYS = ['AliasName', 'TargetKeyId'] as const;

/**
 * GetKeyRotationStatus returns RotationPeriodInDays only while rotation is on, though the schema
 * marks it write-only.
 */
const KEY_READBACK_KEYS = [
  'Description',
  'EnableKeyRotation',
  'Enabled',
  'KeyPolicy',
  'KeySpec',
  'KeyUsage',
  'MultiRegion',
  'Origin',
  'RotationPeriodInDays',
  'Tags',
] as const;
