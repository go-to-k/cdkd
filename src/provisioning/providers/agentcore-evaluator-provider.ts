/**
 * SDK Provider for AWS::BedrockAgentCore::Evaluator
 *
 * Provisions custom evaluators (LLM-as-a-Judge or code-based Lambda
 * configs) for AgentCore quality evaluations via the
 * `bedrock-agentcore-control` control plane (issue #1058).
 *
 * Uses direct SDK calls (`CreateEvaluator` / `UpdateEvaluator` /
 * `DeleteEvaluator` / `GetEvaluator`) instead of Cloud Control for the same
 * reasons as the sibling `agentcore-runtime-provider.ts`: synchronous
 * responses, immediate error surfaces, and no CC-API polling overhead.
 *
 * CFn <-> SDK mapping notes (verified against the registry schema and
 * `@aws-sdk/client-bedrock-agentcore-control` typings):
 * - The physical id is the Evaluator ARN (the type's primaryIdentifier, so
 *   `Ref` matches CloudFormation); the SDK ops take the evaluator ID, which
 *   is the ARN's final `evaluator/<id>` path segment.
 * - `EvaluatorConfig` is a union (`LlmAsAJudge` | `CodeBased`) whose member
 *   and field names map 1:1 to the SDK's camelCase shapes — EXCEPT the
 *   free-form `AdditionalModelRequestFields` document, whose inner keys are
 *   model-specific request fields (e.g. `top_k`) and must be passed
 *   verbatim (see `agentcore-case-convert.ts`).
 * - CFn `Tags` is a `[{Key, Value}]` list; the SDK's create/tag ops take a
 *   `Record<string, string>` map. `UpdateEvaluator` does not accept tags,
 *   so tag changes go through `TagResource` / `UntagResource`.
 * - `EvaluatorName` is the type's only createOnly property; a name change
 *   is classified as replacement by the deploy engine's registry-schema
 *   createOnly fallback (`create-only-properties.ts`) — no per-provider
 *   replacement logic needed.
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

/**
 * The `EvaluatorConfig` subtree keys whose values are free-form JSON
 * documents (user/model-defined keys) that must NOT be case-converted.
 */
const CFN_PRESERVE_KEYS: ReadonlySet<string> = new Set(['AdditionalModelRequestFields']);
const SDK_PRESERVE_KEYS: ReadonlySet<string> = new Set(['additionalModelRequestFields']);

/**
 * Extract the evaluator ID from an evaluator ARN
 * (`arn:...:evaluator/<id>` → `<id>`). Falls back to the input verbatim
 * when it does not look like an ARN (already an ID).
 */
export function evaluatorIdFromArn(arnOrId: string): string {
  const marker = ':evaluator/';
  const idx = arnOrId.indexOf(marker);
  return idx >= 0 ? arnOrId.slice(idx + marker.length) : arnOrId;
}

/**
 * go-to-k/cdkd#6242: the attribute map every path records, built from ONE
 * evaluator read-back. `EvaluatorType` / `Provider` come only from
 * `GetEvaluator` (`CreateEvaluator` / `UpdateEvaluator` answer neither), so
 * create and update read the evaluator back once; a member AWS did not return
 * stays ABSENT. Measured on real CloudFormation (us-east-1, 2026-11-14): a
 * code-based evaluator answers `EvaluatorType: "CustomCode"`,
 * `Provider: "Custom"`, AWS's own strings, served verbatim.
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

/** A recorded `CreatedAt` back as a `Date`, or `undefined` for anything else (a mask, a non-string). */
function recordedDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * go-to-k/cdkd#7653: `DeleteEvaluator` refuses a delete that lands while
 * ANOTHER evaluator's delete in the same account is in flight, with
 * `ConflictException: Concurrent Modification of Evaluator, please wait and
 * try again`; the refused evaluator is left ACTIVE. Measured (us-east-1,
 * 2026-12-03) to 30-way: 4 to 10 parallel deletes refused 8 to 30% of calls,
 * every one accepted on a re-send within 2.7 s; at 30-way 3 to 4 evaluators per
 * round were refused, each once, and accepted within 13.4 s, a window
 * stretched by AWS throttling the same burst. Parallel creates and updates
 * were never refused. CloudFormation deletes the same stack (8 evaluators) by retrying
 * the refused deletes. An evaluator a live online evaluation configuration
 * still uses is refused with `ValidationException` ("Cannot delete a locked
 * evaluator"), never this, so retrying this one class masks no reference.
 */
export function isConcurrentEvaluatorDelete(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ConflictException' &&
    /concurrent modification/i.test(error.message)
  );
}

/**
 * The re-send schedule after a concurrent-modification refusal (#7653): 1, 2,
 * 4, then 5 s waits, 32 s in all, above the measured 13.4 s at 30-way.
 */
export const CONCURRENT_DELETE_RETRY = {
  initialDelayMs: 1_000,
  maxDelayMs: 5_000,
  maxRetries: 8,
} as const;

/** SDK `Record<string, string>` tag map → CFn `[{Key, Value}]` list. */
function tagMapToCfnList(tags: Record<string, string>): Array<{ Key: string; Value: string }> {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
const AGENTCORE_EVALUATOR_READBACK_KEYS: readonly string[] = [
  'Description',
  'EvaluatorConfig',
  'EvaluatorName',
  'KmsKeyArn',
  'Level',
  'Tags',
];

/**
 * AWS BedrockAgentCore Evaluator Provider
 */
export class AgentCoreEvaluatorProvider implements ResourceProvider {
  private client: BedrockAgentCoreControlClient;
  private logger = getLogger().child('AgentCoreEvaluatorProvider');

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). A delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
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

  /**
   * Issue #1160 (`ResourceProvider.removalHandledInUpdate`): every handled
   * property, each removal handled by `update()`, so the shared caller warns
   * about none. `UpdateEvaluator` keeps an omitted field (merge semantics),
   * and a CloudFormation A/B (us-east-1) showed CloudFormation KEEPS a removed
   * Description and KmsKeyArn too (same evaluator, `UPDATE_COMPLETE`, both
   * values still set), so omitting them matches CloudFormation and no
   * `removalDefaults` apply.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::BedrockAgentCore::Evaluator',
      new Set<string>([
        // Create-only: a removal replaces.
        'EvaluatorName',
        // Required by the schema: a valid template cannot remove them.
        'EvaluatorConfig',
        'Level',
        // Omitted from the merge-semantics UpdateEvaluator, which keeps them,
        // as CloudFormation does.
        'Description',
        'KmsKeyArn',
        // Diffed by TagResource / UntagResource, removal included.
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Every check `create()` makes on the bag before its first AWS call. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; evaluatorName: string } {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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

  /**
   * Create a BedrockAgentCore Evaluator
   */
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

      // go-to-k/cdkd#6242: one read-back for the members the create
      // response lacks; the create's own answer when that read fails.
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

  /**
   * Update a BedrockAgentCore Evaluator.
   *
   * `UpdateEvaluator` covers Description / EvaluatorConfig / Level /
   * KmsKeyArn; tag changes are applied via TagResource / UntagResource
   * (the update op does not accept tags). `EvaluatorName` is createOnly —
   * the deploy engine replaces the resource instead of calling this.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating BedrockAgentCore Evaluator ${logicalId}: ${physicalId}`);
    // go-to-k/cdkd#2613: the update addresses the evaluator by the id inside the recorded ARN, so a
    // client in another region than the state record would send it, and the tag sync after it, to
    // a region this record was not written through. Outside the try: a refusal is not an AWS
    // failure to re-label. Refuse before any call; the client's region is resolved only when there
    // is one to compare with.
    assertRegionMatch(
      context?.expectedRegion ? await this.client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input: Record<string, any> = {
        evaluatorId: evaluatorIdFromArn(physicalId),
      };
      // An absent field is KEPT by UpdateEvaluator, and CloudFormation keeps a
      // removed Description / KmsKeyArn too (issue #1160 A/B): no clear here.
      // go-to-k/cdkd#7051: so a revert's read-back `''` (no description) has
      // nothing to send, and `description` has a minimum length of 1.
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

      // go-to-k/cdkd#6242: `attributes` REPLACES the record, so it carries the
      // full set. The update answers `Status` / `UpdatedAt`; `CreatedAt` never
      // changes and `EvaluatorType` / `Provider` follow the `EvaluatorConfig`,
      // so the record's are carried, and the evaluator is read back once only
      // when the config changed or the record lacks one (written before they
      // were recorded — a record updated before this also lost `CreatedAt`).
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
      // A caller handing no record at all reads only on a config change. The
      // gap test uses the members AWS always answers: `provider` is optional
      // in `GetEvaluator`, so keying on it would re-read on every update of an
      // evaluator AWS reports none for.
      const reRead =
        configChanged ||
        (recorded !== undefined &&
          (carried.createdAt === undefined || carried.evaluatorType === undefined));
      // A failed read after a config change drops the carried type / provider,
      // which may be stale; the resolver's heal re-reads them later.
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

  /**
   * Apply CFn tag-list changes via TagResource / UntagResource. Both sides are
   * read through `planTagDiff` (go-to-k/cdkd#3994): an unreadable record
   * untags nothing.
   */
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

  /**
   * Delete a BedrockAgentCore Evaluator
   */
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
      // go-to-k/cdkd#7653: a real in-use reference is never retried; the wrap
      // withholds AWS's text, so name the holder here.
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /** The retry wait; a field so a test can skip real waits. */
  protected concurrentDeleteSleep: ((ms: number) => Promise<void>) | undefined = undefined;

  /**
   * `DeleteEvaluator`, re-sent while AWS refuses it for another evaluator's
   * in-flight delete ({@link isConcurrentEvaluatorDelete}, go-to-k/cdkd#7653),
   * on {@link CONCURRENT_DELETE_RETRY}'s schedule; Ctrl-C ends the wait. Any
   * other failure, and the last refusal, is thrown to `delete()`'s catch, so
   * the engine's own classifiers decide on it as before.
   */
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

  /**
   * go-to-k/cdkd#6242: `GetEvaluator` after a create / update, or `undefined`
   * when it fails: the operation itself succeeded, so a failed read omits the
   * members only it supplies rather than failing the deploy (the resolver's
   * heal re-reads them on a later one).
   */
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

  /**
   * Get resource attribute (for Fn::GetAtt resolution). The CFn read-only
   * attribute set is EvaluatorArn / EvaluatorId / Status / CreatedAt /
   * UpdatedAt / EvaluatorType / Provider.
   */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return AGENTCORE_EVALUATOR_READBACK_KEYS;
  }

  /**
   * Read the AWS-current Evaluator configuration in CFn-property shape.
   *
   * Issues `GetEvaluator` + `ListTagsForResource` and surfaces the keys
   * `create()` accepts, re-shaped to PascalCase (the free-form
   * `additionalModelRequestFields` document is passed through verbatim).
   * Returns `RESOURCE_NOT_FOUND` when the evaluator is gone
   * (`ResourceNotFoundException`).
   */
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
      // go-to-k/cdkd#6759: only a gone evaluator omits the key; any other
      // failure (AccessDenied, throttling) throws, so `cdkd drift` reports
      // the resource not compared instead of never comparing its Tags.
      if (!(err instanceof ResourceNotFoundException)) throw err;
      this.logger.debug(
        `Failed to read tags for evaluator ${physicalId}: ${describeAwsFailure(err).detail}`
      );
    }

    return result;
  }

  /**
   * Adopt an existing BedrockAgentCore Evaluator into cdkd state.
   *
   * **Explicit override only.** Pass `--resource <logicalId>=<value>` where
   * `<value>` is the evaluator ARN or the bare evaluator ID; an ID is
   * resolved to the canonical ARN (the physical id shape `create()`
   * records) via `GetEvaluator`.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) {
      return null;
    }
    // Issue #3627: both forms are read back, so the record carries `Status` /
    // `CreatedAt` as `create()` records them; the ARN form made no AWS call and
    // the resolver served the ARN for both. A missing evaluator is `null`.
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

  /** go-to-k/cdkd#7977: whether no evaluator is at the ARN `physicalId` (`GetEvaluator` ResourceNotFoundException). */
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
