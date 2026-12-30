import {
  EventBridgeClient,
  CreateArchiveCommand,
  DeleteArchiveCommand,
  DescribeArchiveCommand,
  UpdateArchiveCommand,
  ResourceNotFoundException,
  type CreateArchiveCommandInput,
  type UpdateArchiveCommandInput,
} from '@aws-sdk/client-eventbridge';
import { readCopyIdentityInRegion } from '../recreated-copy-identity.js';
import { identityTimestamp } from '../../deployment/recorded-identity-attributes.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { isResourceNotFound } from './orphan-absence-ids.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, verbosePointerTail } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { isThrottlingError, isTransientServerError } from '../../deployment/retryable-errors.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { generatedNameFor } from '../resource-name.js';
import { coerceCfnInteger } from '../config-shape.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { definedAttributes } from '../attribute-map.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';

const RESOURCE_TYPE = 'AWS::Events::Archive';

export function archiveEventPattern(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function eventPatternKey(value: unknown): string | undefined {
  const doc = archiveEventPattern(value);
  if (doc === undefined) return undefined;
  try {
    return JSON.stringify(sortKeys(JSON.parse(doc)));
  } catch {
    return doc;
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortKeys(record[key])])
  );
}

const SETTLED_STATES = new Set(['ENABLED', 'DISABLED']);
const FAILED_STATES = new Set(['CREATE_FAILED', 'UPDATE_FAILED']);

/**
 * SDK rather than Cloud Control: on AWS Emulator a CC create succeeds but the archive never
 * reaches EventBridge.
 */
export class EventBridgeArchiveProvider implements ResourceProvider {
  private eventBridgeClient: EventBridgeClient;
  private logger = getLogger().child('EventBridgeArchiveProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Events::Archive',
      new Set([
        'ArchiveName',
        'SourceArn',
        'Description',
        'EventPattern',
        'RetentionDays',
        'KmsKeyIdentifier',
      ]),
    ],
  ]);

  /**
   * CloudFormation leaves removed properties live, and UpdateArchive refuses a call with none;
   * list only create-only keys.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    ['AWS::Events::Archive', new Set(['ArchiveName', 'SourceArn'])],
  ]);

  stateWait = {
    pollIntervalMs: 2_000,
    timeoutMs: 300_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  constructor() {
    this.eventBridgeClient = getAwsClients().eventBridge;
  }

  private createClient: Promise<EventBridgeClient> | undefined;

  /**
   * No SDK retry on 5xx: CreateArchive has no token, so a replay fails as already-exists against
   * its own archive.
   */
  private getCreateClient(): Promise<EventBridgeClient> {
    const shared = this.eventBridgeClient;
    if (!(shared instanceof EventBridgeClient)) return Promise.resolve(shared);
    this.createClient ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(new EventBridgeClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  private wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(failure.detail).message));
    return markRedactedCause(
      build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  private retentionDays(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): number | undefined {
    const value = properties['RetentionDays'];
    if (value === undefined || value === null) return undefined;
    const n = coerceCfnInteger(value);
    if (n !== undefined && n >= 0) return n;
    throw markNonRetryable(
      new ProvisioningError(
        `RetentionDays of ${logicalId} must be an integer >= 0 (0 keeps events indefinitely)`,
        RESOURCE_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { sourceArn: string; retentionDays: number | undefined } {
    const sourceArn = properties['SourceArn'];
    if (typeof sourceArn !== 'string' || sourceArn === '') {
      throw markNonRetryable(
        new ProvisioningError(
          `SourceArn is required for EventBridge archive ${logicalId}`,
          resourceType,
          logicalId
        )
      );
    }
    const declaredName = properties['ArchiveName'];
    if (declaredName !== undefined && declaredName !== null && typeof declaredName !== 'string') {
      throw markNonRetryable(
        new ProvisioningError(
          `ArchiveName of EventBridge archive ${logicalId} must be a string`,
          resourceType,
          logicalId
        )
      );
    }
    const retentionDays = this.retentionDays(properties, logicalId);
    return { sourceArn, retentionDays };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const { sourceArn, retentionDays } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    const name =
      (properties['ArchiveName'] as string | undefined) ||
      generatedNameFor('AWS::Events::Archive', logicalId);

    this.logger.debug(mask(`Creating EventBridge archive ${logicalId}: ${name}`));

    let created = false;
    try {
      const input: CreateArchiveCommandInput = { ArchiveName: name, EventSourceArn: sourceArn };
      if (properties['Description'] !== undefined && properties['Description'] !== null) {
        input.Description = properties['Description'] as string;
      }
      const pattern = archiveEventPattern(properties['EventPattern']);
      if (pattern !== undefined) input.EventPattern = pattern;
      if (retentionDays !== undefined) input.RetentionDays = retentionDays;
      if (properties['KmsKeyIdentifier']) {
        input.KmsKeyIdentifier = properties['KmsKeyIdentifier'] as string;
      }

      const createClient = await this.getCreateClient();
      const response = await createClient.send(new CreateArchiveCommand(input));
      created = true;
      reportCreatedResource(logicalId, resourceType, name);

      let arn = response.ArchiveArn;
      if (!SETTLED_STATES.has(response.State ?? 'ENABLED')) {
        arn = (await this.waitForSettled(name, logicalId, 'create', mask)) ?? arn;
      }

      return {
        physicalId: name,
        attributes: definedAttributes({ Arn: arn }),
        copyIdentity: identityTimestamp(response.CreationTime),
      };
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      let thrown = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create EventBridge archive ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            created ? name : undefined,
            cause
          )
      );
      if (created)
        thrown = await continueAfterDeadline(() =>
          this.retireFailedCreate(thrown, logicalId, resourceType, name, mask)
        );
      throw thrown;
    }
  }

  private async retireFailedCreate(
    thrown: ProvisioningError,
    logicalId: string,
    resourceType: string,
    name: string,
    mask: MaskerFn
  ): Promise<ProvisioningError> {
    try {
      await this.eventBridgeClient.send(new DeleteArchiveCommand({ ArchiveName: name }));
      retractCreatedResource(logicalId, resourceType, name);
      return thrown;
    } catch (cleanupError) {
      if (cleanupError instanceof ResourceNotFoundException) {
        retractCreatedResource(logicalId, resourceType, name);
        return thrown;
      }
      const failure = describeAwsFailure(cleanupError);
      this.logger.debug(
        mask(`Failed to delete archive ${name} after its create failed: ${failure.detail}`)
      );
      this.logger.warn(
        mask(
          safeMsg`EventBridge archive ${logicalId} (${name}) was created but its create failed, and deleting it failed too (${failure.summary}). Delete it before the next deploy: aws events delete-archive --archive-name ${name}`
        )
      );
      return markCreatedBeforeFailure(thrown, logicalId, resourceType, name);
    }
  }

  private async waitForSettled(
    name: string,
    logicalId: string,
    operation: 'create' | 'update',
    mask: MaskerFn
  ): Promise<string | undefined> {
    if (process.env['CDKD_NO_WAIT'] === 'true') {
      this.logger.debug(
        mask(
          `Skipping the ${operation} wait for EventBridge archive ${logicalId} (CDKD_NO_WAIT=true)`
        )
      );
      deferReadiness(logicalId, RESOURCE_TYPE, name, (signal) =>
        this.pollUntilSettled(name, logicalId, operation, mask, signal)
      );
      return undefined;
    }
    return this.pollUntilSettled(name, logicalId, operation, mask);
  }

  private async pollUntilSettled(
    name: string,
    logicalId: string,
    operation: 'create' | 'update',
    mask: MaskerFn,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const { pollIntervalMs } = this.stateWait;
    const sleep = (ms: number): Promise<void> => abortableSleep(this.stateWait.sleep, ms, signal);
    const timeoutMs = halfTimeoutWaitCapMs(RESOURCE_TYPE, this.stateWait.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const watch = startInterruptWatch(`EventBridge archive ${logicalId} ${operation} wait`);
    try {
      for (;;) {
        let resp: Awaited<ReturnType<typeof this.describeArchive>>;
        try {
          resp = await this.describeArchive(name);
        } catch (error) {
          if (!isThrottlingError(error) && !isTransientServerError(error)) throw error;
          if (Date.now() >= deadline) throw error;
          this.logger.debug(mask(`EventBridge archive ${name}: state read failed transiently`));
          if (watch.isInterrupted()) throw watch.onInterrupted();
          await deadlineRetrySleep(pollIntervalMs, error, (ms) => sleep(ms));
          continue;
        }
        const state = resp.State;
        if (state === undefined || SETTLED_STATES.has(state)) return resp.ArchiveArn;
        if (FAILED_STATES.has(state)) {
          // StateReason can name the caller's role: log it at debug only, never in the thrown
          // message.
          if (resp.StateReason) {
            this.logger.debug(
              mask(`EventBridge archive ${logicalId} entered ${state}: ${resp.StateReason}`)
            );
          }
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`EventBridge archive ${logicalId} entered ${state}.` + verbosePointerTail(),
              RESOURCE_TYPE,
              logicalId,
              name
            )
          );
        }
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              `EventBridge archive ${logicalId} was still ${state} ${Math.round(timeoutMs / 1000)}s after the ${operation} call`,
              RESOURCE_TYPE,
              logicalId,
              name
            )
          );
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        this.logger.debug(mask(`EventBridge archive ${name} state: ${state}, waiting`));
        await sleep(pollIntervalMs);
      }
    } finally {
      watch.dispose();
    }
  }

  private describeArchive(name: string) {
    return this.eventBridgeClient.send(new DescribeArchiveCommand({ ArchiveName: name }));
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // The physical id is a name: check region before any call, or a same-named archive elsewhere
    // is updated.
    assertRegionMatch(
      context?.expectedRegion ? await this.eventBridgeClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    // A malformed RetentionDays from a state record (rollback, drift revert) is left live rather
    // than refused.
    let retentionDays: number | undefined;
    try {
      retentionDays = this.retentionDays(properties, logicalId, physicalId);
    } catch (error) {
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) throw error;
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): RetentionDays is not an integer >= 0; the archive keeps its current retention.`
      );
    }

    try {
      const declared = (value: unknown): boolean => value !== undefined && value !== null;
      const descChanged =
        declared(properties['Description']) &&
        properties['Description'] !== previousProperties['Description'];
      const patternChanged =
        archiveEventPattern(properties['EventPattern']) !== undefined &&
        eventPatternKey(properties['EventPattern']) !==
          eventPatternKey(previousProperties['EventPattern']);
      const retentionChanged =
        retentionDays !== undefined &&
        retentionDays !== coerceCfnInteger(previousProperties['RetentionDays']);
      const kmsChanged =
        declared(properties['KmsKeyIdentifier']) &&
        properties['KmsKeyIdentifier'] !== previousProperties['KmsKeyIdentifier'];

      if (!descChanged && !patternChanged && !retentionChanged && !kmsChanged) {
        // Return no `attributes`: the map replaces the record, and `{}` would erase `Arn`.
        return { physicalId, wasReplaced: false };
      }

      this.logger.debug(mask(`Updating EventBridge archive ${logicalId}: ${physicalId}`));
      const input: UpdateArchiveCommandInput = { ArchiveName: physicalId };
      if (properties['Description'] !== undefined && properties['Description'] !== null) {
        input.Description = properties['Description'] as string;
      }
      const pattern = archiveEventPattern(properties['EventPattern']);
      if (pattern !== undefined) input.EventPattern = pattern;
      if (retentionDays !== undefined) input.RetentionDays = retentionDays;
      if (properties['KmsKeyIdentifier'] !== undefined && properties['KmsKeyIdentifier'] !== null) {
        input.KmsKeyIdentifier = properties['KmsKeyIdentifier'] as string;
      }
      const response = await this.eventBridgeClient.send(new UpdateArchiveCommand(input));
      let arn = response.ArchiveArn;
      if (!SETTLED_STATES.has(response.State ?? 'ENABLED')) {
        arn = (await this.waitForSettled(physicalId, logicalId, 'update', mask)) ?? arn;
      }
      // Omit `attributes` without an ARN: `{}` would erase the recorded `Arn`.
      return { physicalId, wasReplaced: false, ...(arn ? { attributes: { Arn: arn } } : {}) };
    } catch (error) {
      if (error instanceof CdkdError || isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update EventBridge archive ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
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
    this.logger.debug(safeMsg`Deleting EventBridge archive ${logicalId}: ${physicalId}`);
    const mask = maskerOrIdentity(context?.maskSecrets);
    // The physical id is a name: check region before the call, or a same-named archive elsewhere
    // is deleted.
    assertRegionMatch(
      context?.expectedRegion ? await this.eventBridgeClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-delete'
    );
    try {
      await this.eventBridgeClient.send(new DeleteArchiveCommand({ ArchiveName: physicalId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.eventBridgeClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(safeMsg`EventBridge archive ${physicalId} does not exist, skipping`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete EventBridge archive ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found means gone; other wrapped errors named `NotFound` must not read
      // as deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(failure)
        : failure;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName !== 'Arn') return undefined;
    const resp = await this.eventBridgeClient.send(
      new DescribeArchiveCommand({ ArchiveName: physicalId })
    );
    return resp.ArchiveArn;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Events::Archive') return undefined;
    if (!/^[.\-_A-Za-z0-9]+$/.test(physicalId)) return undefined;
    const client = this.eventBridgeClient;
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await client.send(new DescribeArchiveCommand({ ArchiveName: physicalId }));
      return resp.ArchiveName === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(client, context.expectedRegion, probe, isResourceNotFound);
  }

  recreatedCopyIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string; signal?: AbortSignal }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::Events::Archive') return Promise.resolve(undefined);
    if (!/^[.\-_A-Za-z0-9]+$/.test(physicalId)) return Promise.resolve(undefined);
    const client = this.eventBridgeClient;
    return readCopyIdentityInRegion(
      client,
      context,
      async (options) => {
        const resp = await client.send(
          new DescribeArchiveCommand({ ArchiveName: physicalId }),
          options
        );
        return resp.ArchiveName === physicalId ? identityTimestamp(resp.CreationTime) : undefined;
      },
      isResourceNotFound
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ARCHIVE_READBACK_KEYS;
  }

  /**
   * Always emit Description, RetentionDays and KmsKeyIdentifier defaults so console changes show
   * as drift.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const resp = await this.eventBridgeClient.send(
        new DescribeArchiveCommand({ ArchiveName: physicalId })
      );
      const result: Record<string, unknown> = {};
      if (resp.ArchiveName !== undefined) result['ArchiveName'] = resp.ArchiveName;
      if (resp.EventSourceArn !== undefined) result['SourceArn'] = resp.EventSourceArn;
      result['Description'] = resp.Description ?? '';
      if (resp.EventPattern !== undefined && resp.EventPattern !== '') {
        try {
          result['EventPattern'] = JSON.parse(resp.EventPattern) as unknown;
        } catch {
          result['EventPattern'] = resp.EventPattern;
        }
      }
      result['RetentionDays'] = resp.RetentionDays ?? 0;
      result['KmsKeyIdentifier'] = resp.KmsKeyIdentifier ?? '';
      return result;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  /**
   * No lookup without a name: a ListArchives match could adopt another stack's archive, which
   * destroy would delete.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'ArchiveName');
    if (!explicit) return null;
    try {
      const resp = await this.eventBridgeClient.send(
        new DescribeArchiveCommand({ ArchiveName: explicit })
      );
      return { physicalId: explicit, attributes: definedAttributes({ Arn: resp.ArchiveArn }) };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }
}

const ARCHIVE_READBACK_KEYS = [
  'ArchiveName',
  'Description',
  'EventPattern',
  'KmsKeyIdentifier',
  'RetentionDays',
  'SourceArn',
] as const;
