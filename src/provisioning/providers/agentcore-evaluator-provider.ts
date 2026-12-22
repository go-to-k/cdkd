/**
 * The physical id is the Evaluator ARN, so `Ref` matches CloudFormation; SDK ops take the id after
 * `evaluator/`.
 */
import {
  BedrockAgentCoreControlClient,
  CreateEvaluatorCommand,
  UpdateEvaluatorCommand,
  DeleteEvaluatorCommand,
  GetEvaluatorCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
  type GetEvaluatorCommandOutput,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { getLogger } from '../../utils/logger.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  createMaskedRetryLogger,
  maskerOrIdentity,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { withRetry } from '../../deployment/retry.js';
import { markNotGone } from '../not-gone.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { pascalToCamelCaseKeys, camelToPascalCaseKeys } from './agentcore-case-convert.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { definedAttributes } from '../attribute-map.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../tag-list.js';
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

/** Free-form documents with model-defined keys: never case-convert them. */
const CFN_PRESERVE_KEYS: ReadonlySet<string> = new Set(['AdditionalModelRequestFields']);
const SDK_PRESERVE_KEYS: ReadonlySet<string> = new Set(['additionalModelRequestFields']);

export function evaluatorIdFromArn(arnOrId: string): string {
  const marker = ':evaluator/';
  const idx = arnOrId.indexOf(marker);
  return idx >= 0 ? arnOrId.slice(idx + marker.length) : arnOrId;
}

/**
 * Only `GetEvaluator` returns `EvaluatorType` / `Provider`; a member AWS did not return stays
 * absent.
 */
export function evaluatorAttributes(
  evaluatorArn: string,
  read: {
    evaluatorId?: string | undefined;
    status?: string | undefined;
    createdAt?: Date | undefined;
    updatedAt?: Date | undefined;
    evaluatorType?: string | undefined;
    provider?: string | undefined;
  }
): Record<string, unknown> {
  return definedAttributes({
    EvaluatorArn: evaluatorArn,
    EvaluatorId: read.evaluatorId ?? evaluatorIdFromArn(evaluatorArn),
    Status: read.status,
    CreatedAt: read.createdAt?.toISOString(),
    UpdatedAt: read.updatedAt?.toISOString(),
    EvaluatorType: nonEmptyString(read.evaluatorType),
    Provider: nonEmptyString(read.provider),
  });
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

function recordedDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * AWS refuses concurrent evaluator deletes in an account with ConflictException; a re-send
 * succeeds. An in-use evaluator gets ValidationException.
 */
export function isConcurrentEvaluatorDelete(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ConflictException' &&
    /concurrent modification/i.test(error.message)
  );
}

export const CONCURRENT_DELETE_RETRY = {
  initialDelayMs: 1_000,
  maxDelayMs: 5_000,
  maxRetries: 8,
} as const;

function tagMapToCfnList(tags: Record<string, string>): Array<{ Key: string; Value: string }> {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

const AGENTCORE_EVALUATOR_READBACK_KEYS: readonly string[] = [
  'Description',
  'EvaluatorConfig',
  'EvaluatorName',
  'KmsKeyArn',
  'Level',
  'Tags',
];

export class AgentCoreEvaluatorProvider implements ResourceProvider {
  private client: BedrockAgentCoreControlClient;
  private logger = getLogger().child('AgentCoreEvaluatorProvider');

  /**
   * Thrown messages are persisted: keep AWS text to `cause` and masked debug. `build` runs twice
   * (no side effects) and must pass `error` as `cause`.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::BedrockAgentCore::Evaluator',
      new Set<string>([
        'EvaluatorName',
        'Description',
        'EvaluatorConfig',
        'Level',
        'KmsKeyArn',
        'Tags',
      ]),
    ],
  ]);

  /** CloudFormation also keeps a removed Description / KmsKeyArn, so no `removalDefaults` apply. */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::BedrockAgentCore::Evaluator',
      new Set<string>([
        'EvaluatorName',
        'EvaluatorConfig',
        'Level',
        'Description',
        'KmsKeyArn',
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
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
  ): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; evaluatorName: string } {
    const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

    const evaluatorName = properties['EvaluatorName'] as string;
    if (!evaluatorName) {
      throw new ProvisioningError(
        `EvaluatorName is required for ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    if (properties['EvaluatorConfig'] === undefined) {
      throw new ProvisioningError(
        `EvaluatorConfig is required for ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    if (properties['Level'] === undefined) {
      throw new ProvisioningError(`Level is required for ${logicalId}`, resourceType, logicalId);
    }
    return { desiredTags, evaluatorName };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating BedrockAgentCore Evaluator ${logicalId}`);
    const { desiredTags, evaluatorName } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input: Record<string, any> = {
        evaluatorName,
        evaluatorConfig: pascalToCamelCaseKeys(properties['EvaluatorConfig'], CFN_PRESERVE_KEYS),
        level: properties['Level'],
      };
      if (properties['Description'] !== undefined) {
        input['description'] = properties['Description'];
      }
      if (properties['KmsKeyArn'] !== undefined) {
        input['kmsKeyArn'] = properties['KmsKeyArn'];
      }
      if (desiredTags.length > 0) {
        input['tags'] = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      const response = await this.client.send(new CreateEvaluatorCommand(input as any));

      const evaluatorArn = response.evaluatorArn!;
      const evaluatorId = response.evaluatorId!;

      this.logger.debug(`Created BedrockAgentCore Evaluator: ${evaluatorId} (${evaluatorArn})`);

      const read =
        (await this.readBackEvaluator(evaluatorId, maskerOrIdentity(context?.maskSecrets))) ??
        response;
      return {
        physicalId: evaluatorArn,
        attributes: evaluatorAttributes(evaluatorArn, { ...read, evaluatorId }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create BedrockAgentCore Evaluator ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating BedrockAgentCore Evaluator ${logicalId}: ${physicalId}`);
    // Region check stays before any AWS call and outside the try, so a refusal is not re-labelled
    // as an AWS failure.
    assertRegionMatch(
      context?.expectedRegion ? await this.client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input: Record<string, any> = {
        evaluatorId: evaluatorIdFromArn(physicalId),
      };
      // UpdateEvaluator keeps omitted fields, as CloudFormation does; `description` has min length
      // 1, so a readback `''` is not sent.
      const revertNoDescription =
        context?.desiredFromAwsReadback === true && properties['Description'] === '';
      if (properties['Description'] !== undefined && !revertNoDescription) {
        input['description'] = properties['Description'];
      }
      if (properties['EvaluatorConfig'] !== undefined) {
        input['evaluatorConfig'] = pascalToCamelCaseKeys(
          properties['EvaluatorConfig'],
          CFN_PRESERVE_KEYS
        );
      }
      if (properties['Level'] !== undefined) {
        input['level'] = properties['Level'];
      }
      if (properties['KmsKeyArn'] !== undefined) {
        input['kmsKeyArn'] = properties['KmsKeyArn'];
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      const response = await this.client.send(new UpdateEvaluatorCommand(input as any));

      await this.syncTags(
        physicalId,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );

      const evaluatorArn = response.evaluatorArn ?? physicalId;

      this.logger.debug(`Successfully updated BedrockAgentCore Evaluator ${logicalId}`);

      // `attributes` REPLACES the recorded map, so it must carry the full set.
      const recorded = context?.recordedAttributes;
      const carried = {
        ...response,
        createdAt: recordedDate(recorded?.['CreatedAt']),
        evaluatorType: nonEmptyString(recorded?.['EvaluatorType']),
        provider: nonEmptyString(recorded?.['Provider']),
      };
      const configChanged =
        JSON.stringify(properties['EvaluatorConfig']) !==
        JSON.stringify(previousProperties['EvaluatorConfig']);
      // Do not key the re-read on `provider`: `GetEvaluator` may never return it.
      const reRead =
        configChanged ||
        (recorded !== undefined &&
          (carried.createdAt === undefined || carried.evaluatorType === undefined));
      // A failed read after a config change must drop the carried type / provider, which may be
      // stale.
      const read = reRead
        ? ((await this.readBackEvaluator(
            evaluatorIdFromArn(evaluatorArn),
            maskerOrIdentity(context?.maskSecrets)
          )) ??
          (configChanged ? { ...carried, evaluatorType: undefined, provider: undefined } : carried))
        : carried;
      return {
        physicalId: evaluatorArn,
        wasReplaced: false,
        attributes: evaluatorAttributes(evaluatorArn, read),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update BedrockAgentCore Evaluator ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async syncTags(
    evaluatorArn: string,
    resourceType: string,
    logicalId: string,
    previousTagsRaw: unknown,
    nextTagsRaw: unknown
  ): Promise<void> {
    const plan = planTagDiff(previousTagsRaw, nextTagsRaw);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const removedKeys = plan.remove;
    const upserts = Object.fromEntries(plan.set);

    if (removedKeys.length > 0) {
      await this.client.send(
        new UntagResourceCommand({ resourceArn: evaluatorArn, tagKeys: removedKeys })
      );
    }
    if (Object.keys(upserts).length > 0) {
      await this.client.send(new TagResourceCommand({ resourceArn: evaluatorArn, tags: upserts }));
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting BedrockAgentCore Evaluator ${logicalId}: ${physicalId}`);

    try {
      await this.sendDelete(evaluatorIdFromArn(physicalId), logicalId, context?.maskSecrets);

      this.logger.debug(`Successfully deleted BedrockAgentCore Evaluator ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Evaluator ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const lockedHint =
        error instanceof Error &&
        error.name === 'ValidationException' &&
        /locked evaluator/i.test(error.message)
          ? ' (the evaluator is locked: an active online evaluation configuration still uses it; remove it from that configuration, or delete the configuration, then re-run)'
          : '';
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete BedrockAgentCore Evaluator ${logicalId}: ${text}${lockedHint}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means gone: `NotFound` text in a wrapped message reads as
      // already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  protected concurrentDeleteSleep: ((ms: number) => Promise<void>) | undefined = undefined;

  private async sendDelete(
    evaluatorId: string,
    logicalId: string,
    maskSecrets: MaskerFn | undefined
  ): Promise<void> {
    const watch = startInterruptWatch(`BedrockAgentCore Evaluator ${logicalId} delete`);
    try {
      await withRetry(
        () => this.client.send(new DeleteEvaluatorCommand({ evaluatorId })),
        logicalId,
        {
          stopAtResourceDeadline: true,
          ...CONCURRENT_DELETE_RETRY,
          isRetryable: (_text, error) => isConcurrentEvaluatorDelete(error),
          logger: createMaskedRetryLogger(this.logger, maskSecrets),
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
          ...(this.concurrentDeleteSleep !== undefined && { sleep: this.concurrentDeleteSleep }),
        }
      );
    } finally {
      watch.dispose();
    }
  }

  /** A failed read-back must not fail the deploy: the create / update itself succeeded. */
  private async readBackEvaluator(
    evaluatorId: string,
    mask: MaskerFn
  ): Promise<GetEvaluatorCommandOutput | undefined> {
    try {
      return await this.client.send(new GetEvaluatorCommand({ evaluatorId }));
    } catch (error) {
      this.logger.debug(
        mask(
          safeMsg`Could not read the evaluator back after the operation: ${describeAwsFailure(error).detail}`
        )
      );
      return undefined;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'EvaluatorArn') {
      return physicalId;
    }
    if (attributeName === 'EvaluatorId') {
      return evaluatorIdFromArn(physicalId);
    }
    if (
      attributeName === 'Status' ||
      attributeName === 'CreatedAt' ||
      attributeName === 'UpdatedAt'
    ) {
      const response = await this.client.send(
        new GetEvaluatorCommand({ evaluatorId: evaluatorIdFromArn(physicalId) })
      );
      if (attributeName === 'Status') return response.status;
      if (attributeName === 'CreatedAt') return response.createdAt?.toISOString();
      return response.updatedAt?.toISOString();
    }
    if (attributeName === 'EvaluatorType' || attributeName === 'Provider') {
      const response = await this.client.send(
        new GetEvaluatorCommand({ evaluatorId: evaluatorIdFromArn(physicalId) })
      );
      return evaluatorAttributes(physicalId, response)[attributeName];
    }

    throw new Error(`Unsupported attribute: ${attributeName} for AWS::BedrockAgentCore::Evaluator`);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return AGENTCORE_EVALUATOR_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let resp;
    try {
      resp = await this.client.send(
        new GetEvaluatorCommand({ evaluatorId: evaluatorIdFromArn(physicalId) })
      );
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    const result: Record<string, unknown> = {};
    if (resp.evaluatorName !== undefined) result['EvaluatorName'] = resp.evaluatorName;
    result['Description'] = resp.description ?? '';
    if (resp.evaluatorConfig !== undefined) {
      result['EvaluatorConfig'] = camelToPascalCaseKeys(resp.evaluatorConfig, SDK_PRESERVE_KEYS);
    }
    if (resp.level !== undefined) result['Level'] = resp.level;
    if (resp.kmsKeyArn !== undefined) result['KmsKeyArn'] = resp.kmsKeyArn;

    try {
      const tagsResp = await this.client.send(
        new ListTagsForResourceCommand({ resourceArn: physicalId })
      );
      result['Tags'] = tagMapToCfnList(tagsResp.tags ?? {});
    } catch (err) {
      // Omit Tags only for a gone evaluator; other failures must throw, so drift reports the
      // resource as not compared.
      if (!(err instanceof ResourceNotFoundException)) throw err;
      this.logger.debug(
        `Failed to read tags for evaluator ${physicalId}: ${describeAwsFailure(err).detail}`
      );
    }

    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) {
      return null;
    }
    // The ARN form is read back too, so the record carries `Status` / `CreatedAt`.
    const isArn = input.knownPhysicalId.includes(':evaluator/');
    let response;
    try {
      response = await this.client.send(
        new GetEvaluatorCommand({ evaluatorId: evaluatorIdFromArn(input.knownPhysicalId) })
      );
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
    const evaluatorArn = isArn ? input.knownPhysicalId : response.evaluatorArn;
    if (!evaluatorArn) return null;
    return {
      physicalId: evaluatorArn,
      attributes: evaluatorAttributes(evaluatorArn, {
        ...response,
        evaluatorId: response.evaluatorId ?? evaluatorIdFromArn(input.knownPhysicalId),
      }),
    };
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::BedrockAgentCore::Evaluator') return undefined;
    const rest = /^evaluator\/[\w-]+$/;
    if (!arnInRegion(physicalId, 'bedrock-agentcore', context.expectedRegion, rest)) {
      return undefined;
    }
    return readAbsenceInRegion(
      this.client,
      context.expectedRegion,
      async () => {
        const { evaluatorArn } = await this.client.send(
          new GetEvaluatorCommand({
            evaluatorId: evaluatorIdFromArn(physicalId),
          })
        );
        return evaluatorArn === undefined || evaluatorArn === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }
}
