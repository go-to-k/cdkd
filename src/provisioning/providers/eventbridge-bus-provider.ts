import {
  EventBridgeClient,
  CreateEventBusCommand,
  UpdateEventBusCommand,
  DescribeEventBusCommand,
  ListTagsForResourceCommand,
  PutPermissionCommand,
  RemovePermissionCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
  type RemovePermissionCommandInput,
  type Tag,
} from '@aws-sdk/client-eventbridge';
import { busReadbackKeys } from './eventbridge-bus/readback-keys.js';
import {
  deleteBusOnceManagedRulesClear,
  MANAGED_RULE_WAIT,
  type ManagedRuleWait,
} from './eventbridge-bus-delete.js';
import { readEventBusAbsence } from './eventbridge-bus/orphan-absence.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import {
  createMaskedRetryLogger,
  maskerOrIdentity,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { withResourcePolicyPrincipalRetry } from '../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../import-helpers.js';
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
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { definedAttributes } from '../attribute-map.js';
import { withRemovalDefaults } from '../update-removal.js';
import { busStatementsOf, removedStatementIds } from '../event-bus-statements.js';
import { declaresNoDeadLetterQueue, sanitizeDeadLetterConfig } from './eventbridge-bus-dlq.js';
import {
  declaredMemberDocument,
  OWN_WRITE_REREAD_DELAYS_MS,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../settle-after-own-write.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

function policyDocument(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function policyKey(value: unknown): string | undefined {
  const doc = policyDocument(value);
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

/**
 * SDK rather than Cloud Control: CC deletes a bus in parallel with its rules, which EventBridge
 * rejects.
 */
export class EventBridgeBusProvider implements ResourceProvider {
  private eventBridgeClient: EventBridgeClient;
  private logger = getLogger().child('EventBridgeBusProvider');
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Events::EventBus',
      new Set([
        'Name',
        'Tags',
        'EventSourceName',
        'Description',
        'KmsKeyIdentifier',
        'Policy',
        'DeadLetterConfig',
        'LogConfig',
      ]),
    ],
  ]);

  /**
   * UpdateEventBus keeps omitted fields, unlike CloudFormation removal; `Policy` is deliberately
   * absent (CFn leaves it live).
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::Events::EventBus',
      new Map<string, unknown>([
        ['Description', ''],
        ['KmsKeyIdentifier', ''],
        ['LogConfig', { Level: 'OFF', IncludeDetail: 'NONE' }],
      ]),
    ],
  ]);

  constructor() {
    this.eventBridgeClient = getAwsClients().eventBridge;
  }

  private createClient: Promise<EventBridgeClient> | undefined;

  /**
   * No SDK retry on 5xx: CreateEventBus has no token, so a replay fails as already-exists against
   * its own bus.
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

  /**
   * Thrown messages are persisted: withhold AWS text. `build` runs twice and must pass `error` as
   * `cause`.
   */
  private wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(failure.detail).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    return markRedactedCause(build(`${mask(failure.summary)}${relay}`));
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
  ): { tags: ReturnType<typeof refuseMalformedDesiredTags>; name: string } {
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    const name = properties['Name'] as string;
    if (!name) {
      throw new ProvisioningError(
        `Name is required for EventBus ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { tags, name };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { tags, name } = this.createPreflight(logicalId, resourceType, properties, context);

    this.logger.debug(`Creating EventBus ${logicalId}: ${name}`);

    let busCreated = false;
    try {
      const createParams: import('@aws-sdk/client-eventbridge').CreateEventBusCommandInput = {
        Name: name,
      };
      if (properties['EventSourceName']) {
        createParams.EventSourceName = properties['EventSourceName'] as string;
      }
      if (properties['Description']) {
        createParams.Description = properties['Description'] as string;
      }
      if (properties['KmsKeyIdentifier']) {
        createParams.KmsKeyIdentifier = properties['KmsKeyIdentifier'] as string;
      }
      if (properties['Tags'] !== undefined && properties['Tags'] !== null) {
        createParams.Tags = tags;
      }
      const dlcCreate = sanitizeDeadLetterConfig(properties['DeadLetterConfig']);
      if (dlcCreate) {
        createParams.DeadLetterConfig = dlcCreate;
      }
      if (properties['LogConfig'] !== undefined) {
        createParams.LogConfig = properties[
          'LogConfig'
        ] as import('@aws-sdk/client-eventbridge').LogConfig;
      }

      const createClient = await this.getCreateClient();
      const response = await createClient.send(new CreateEventBusCommand(createParams));
      busCreated = true;
      reportCreatedResource(logicalId, resourceType, name);

      const policy = policyDocument(properties['Policy']);
      if (policy !== undefined) {
        // New IAM principals propagate late; retry here, since replaying create() would collide
        // with the bus just made.
        const watch = startInterruptWatch(`EventBus ${logicalId} policy`);
        try {
          await withResourcePolicyPrincipalRetry(
            () =>
              this.eventBridgeClient.send(
                new PutPermissionCommand({ EventBusName: name, Policy: policy })
              ),
            logicalId,
            {
              logger: createMaskedRetryLogger(this.logger, context?.maskSecrets),
              isInterrupted: watch.isInterrupted,
              onInterrupted: watch.onInterrupted,
            }
          );
        } finally {
          watch.dispose();
        }
      }

      return {
        physicalId: name,
        attributes: definedAttributes({
          Arn: response.EventBusArn,
          Name: name,
        }),
      };
    } catch (error) {
      if (busCreated) markAuxiliaryFailure(error, logicalId);
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapMaskedError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create EventBus ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            busCreated ? name : undefined,
            cause
          )
      );
      if (busCreated) markCreatedBeforeFailure(thrown, logicalId, resourceType, name);
      throw thrown;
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
    // The physical id is a name: check region before any call; keep outside the try so the refusal
    // is not re-wrapped.
    assertRegionMatch(
      context?.expectedRegion ? await this.eventBridgeClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    properties = withRemovalDefaults(
      this.removalDefaults,
      resourceType,
      properties,
      previousProperties,
      context
    );
    try {
      return await this.applyUpdate(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    } catch (error) {
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update EventBus ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async applyUpdate(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating EventBus ${logicalId}: ${physicalId}`);

    const descChanged = properties['Description'] !== previousProperties['Description'];
    const kmsChanged = properties['KmsKeyIdentifier'] !== previousProperties['KmsKeyIdentifier'];
    const dlcChanged =
      JSON.stringify(properties['DeadLetterConfig']) !==
      JSON.stringify(previousProperties['DeadLetterConfig']);
    const logCfgChanged =
      JSON.stringify(properties['LogConfig']) !== JSON.stringify(previousProperties['LogConfig']);

    if (descChanged || kmsChanged || dlcChanged || logCfgChanged) {
      const updateParams: import('@aws-sdk/client-eventbridge').UpdateEventBusCommandInput = {
        Name: physicalId,
      };
      if (properties['Description'] !== undefined) {
        updateParams.Description = properties['Description'] as string;
      }
      if (properties['KmsKeyIdentifier'] !== undefined) {
        updateParams.KmsKeyIdentifier = properties['KmsKeyIdentifier'] as string;
      }
      if (properties['DeadLetterConfig'] !== undefined) {
        const dlcUpdate = sanitizeDeadLetterConfig(properties['DeadLetterConfig']);
        if (dlcUpdate) {
          updateParams.DeadLetterConfig = dlcUpdate;
        } else if (
          // Clear the DLQ only when the previous side has a real ARN.
          declaresNoDeadLetterQueue(properties['DeadLetterConfig']) &&
          sanitizeDeadLetterConfig(previousProperties['DeadLetterConfig']) !== undefined
        ) {
          if (context?.declaredSetProperties?.has('DeadLetterConfig') === true) {
            // The baseline may have missed a declared DLQ, so never clear it then.
            this.logger.warn(
              safeMsg`${logicalId} (${resourceType}): the drift baseline records no DeadLetterConfig while the template declares one, so the revert leaves the live dead-letter queue in place; run ${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} on the stack to re-capture the baseline.`
            );
          } else {
            updateParams.DeadLetterConfig = { Arn: '' };
          }
        }
      } else if (
        // Use `removedProperties` when given: it is empty on `drift --revert`.
        (context?.removedProperties?.has('DeadLetterConfig') ??
          previousProperties['DeadLetterConfig'] !== undefined) &&
        sanitizeDeadLetterConfig(previousProperties['DeadLetterConfig']) !== undefined
      ) {
        updateParams.DeadLetterConfig = { Arn: '' };
      }
      if (properties['LogConfig'] !== undefined) {
        updateParams.LogConfig = properties[
          'LogConfig'
        ] as import('@aws-sdk/client-eventbridge').LogConfig;
      }
      await this.eventBridgeClient.send(new UpdateEventBusCommand(updateParams));
    }

    // A changed Policy replaces the whole document; do not re-send an unchanged one, so
    // EventBusPolicy statements survive.
    const policy = policyDocument(properties['Policy']);
    const changed =
      policy !== undefined && policyKey(policy) !== policyKey(previousProperties['Policy']);
    const removed =
      changed && context?.desiredFromAwsReadback === true
        ? removedStatementIds(previousProperties['Policy'], properties['Policy'])
        : undefined;
    if (removed !== undefined) {
      for (const StatementId of removed) {
        await this.removeStatement({ EventBusName: physicalId, StatementId });
      }
    } else if (
      changed &&
      context?.desiredFromAwsReadback === true &&
      busStatementsOf(properties['Policy'])?.length === 0
    ) {
      // AWS refuses a policy without a statement.
      await this.removeStatement({ EventBusName: physicalId, RemoveAllPermissions: true });
    } else if (changed) {
      await this.eventBridgeClient.send(
        new PutPermissionCommand({ EventBusName: physicalId, Policy: policy })
      );
    } else if (
      policy === undefined &&
      (context?.removedProperties?.has('Policy') ??
        policyDocument(previousProperties['Policy']) !== undefined)
    ) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): Policy was removed from the template; the bus keeps its current resource policy, as CloudFormation leaves it. Remove its statements with 'aws events remove-permission' if they should go.`
      );
    }

    const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    if (plan.set.size > 0 || plan.remove.length > 0) {
      const describeResponse = await this.eventBridgeClient.send(
        new DescribeEventBusCommand({ Name: physicalId })
      );
      const busArn = describeResponse.Arn;
      if (busArn) {
        if (plan.remove.length > 0) {
          await this.eventBridgeClient.send(
            new UntagResourceCommand({
              ResourceARN: busArn,
              TagKeys: plan.remove,
            })
          );
        }
        if (plan.set.size > 0) {
          const newTags: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
          await this.eventBridgeClient.send(
            new TagResourceCommand({
              ResourceARN: busArn,
              Tags: newTags,
            })
          );
        }
        this.logger.debug(`Updated tags for EventBus ${physicalId}`);
      }
    }

    // Return no `attributes`: `{}` would replace the recorded set.
    return { physicalId, wasReplaced: false };
  }

  private async removeStatement(input: RemovePermissionCommandInput): Promise<void> {
    try {
      await this.eventBridgeClient.send(new RemovePermissionCommand(input));
    } catch (err) {
      // Gone already.
      if (!(err instanceof ResourceNotFoundException)) throw err;
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting EventBus ${logicalId}: ${physicalId}`);
    const mask = maskerOrIdentity(context?.maskSecrets);

    try {
      await deleteBusOnceManagedRulesClear({
        client: this.eventBridgeClient,
        logicalId,
        busName: physicalId,
        resourceType,
        mask,
        wait: this.managedRuleWait,
      });
      this.logger.debug(`Successfully deleted EventBus ${logicalId}`);
    } catch (error) {
      if (error instanceof ProvisioningError || isInterruptedWaitError(error)) throw error;
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.eventBridgeClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`EventBus ${physicalId} does not exist, skipping`);
        return;
      }
      const msg = describeAwsFailure(error).detail;
      if (msg.includes('does not exist')) {
        const clientRegion = await this.eventBridgeClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`EventBus ${physicalId} does not exist, skipping`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete EventBus ${logicalId}: ${text}`,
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

  managedRuleWait: ManagedRuleWait = {
    ...MANAGED_RULE_WAIT,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  readResourceAbsence(id: string, type: string, ctx: { expectedRegion: string }) {
    return readEventBusAbsence(this.eventBridgeClient, id, type, ctx.expectedRegion);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    if (attributeName === 'Arn') {
      return Promise.resolve(undefined);
    }
    if (attributeName === 'Name') {
      return Promise.resolve(physicalId);
    }
    return Promise.resolve(undefined);
  }

  readonly getDriftReadbackKeys = busReadbackKeys;

  /**
   * A sibling EventBusPolicy adds statements to the same document, so settling checks only the
   * declared ones.
   */
  async readCurrentState(
    physicalId: string,
    logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const result = await this.readBus(physicalId);
    if (context?.afterOwnWrite !== true || typeof result !== 'object') return result;
    const declaredDlq = sanitizeDeadLetterConfig(properties?.['DeadLetterConfig'])?.Arn;
    if (declaredDlq !== undefined) {
      const readArn = (result['DeadLetterConfig'] as { Arn: string }).Arn;
      const settledDlq = await settleDeclaredMember<string>(
        readArn === '' ? 'absent' : { value: readArn },
        async () => {
          const resp = await this.eventBridgeClient.send(
            new DescribeEventBusCommand({ Name: physicalId })
          );
          return resp.DeadLetterConfig?.Arn ? { value: resp.DeadLetterConfig.Arn } : 'absent';
        },
        (value) => value === declaredDlq,
        declaredDlq,
        this.ownWriteRereadDelaysMs,
        () =>
          warnUnsettledMember(this.logger, logicalId, 'AWS::Events::EventBus', 'DeadLetterConfig')
      );
      if (typeof settledDlq === 'object') result['DeadLetterConfig'] = { Arn: settledDlq.value };
    }
    const declared = declaredMemberDocument(properties?.['Policy']);
    if (declared === undefined) return result;
    const settled = await settleDeclaredMember(
      result['Policy'] === undefined ? 'absent' : { value: result['Policy'] },
      async () => {
        const resp = await this.eventBridgeClient.send(
          new DescribeEventBusCommand({ Name: physicalId })
        );
        return resp.Policy ? { value: parseBusPolicy(resp.Policy) } : 'absent';
      },
      (value) => declaredStatementsRead(value, declared),
      declared,
      this.ownWriteRereadDelaysMs,
      () => warnUnsettledMember(this.logger, logicalId, 'AWS::Events::EventBus', 'Policy')
    );
    if (typeof settled === 'object') result['Policy'] = settled.value;
    return result;
  }

  private async readBus(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const resp = await this.eventBridgeClient.send(
        new DescribeEventBusCommand({ Name: physicalId })
      );
      const result: Record<string, unknown> = {};
      if (resp.Name !== undefined) result['Name'] = resp.Name;
      result['Description'] = resp.Description ?? '';
      result['KmsKeyIdentifier'] = resp.KmsKeyIdentifier ?? '';
      result['DeadLetterConfig'] = { Arn: resp.DeadLetterConfig?.Arn ?? '' };
      // LogConfig is emit-when-present: a placeholder would cause spurious drift.
      if (resp.LogConfig !== undefined) {
        const lc: Record<string, unknown> = {};
        if (resp.LogConfig.IncludeDetail !== undefined)
          lc['IncludeDetail'] = resp.LogConfig.IncludeDetail;
        if (resp.LogConfig.Level !== undefined) lc['Level'] = resp.LogConfig.Level;
        if (Object.keys(lc).length > 0) result['LogConfig'] = lc;
      }
      if (resp.Policy) result['Policy'] = parseBusPolicy(resp.Policy);
      if (resp.Arn) {
        try {
          const tagsResp = await this.eventBridgeClient.send(
            new ListTagsForResourceCommand({ ResourceARN: resp.Arn })
          );
          const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
          result['Tags'] = tags;
        } catch (err) {
          if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
          throw err;
        }
      }
      return result;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'Name');
    if (explicit) {
      try {
        const bus = await this.eventBridgeClient.send(
          new DescribeEventBusCommand({ Name: explicit })
        );
        return {
          physicalId: explicit,
          attributes: definedAttributes({ Arn: bus.Arn, Name: bus.Name ?? explicit }),
        };
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }

    // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes.
    return null;
  }
}

function parseBusPolicy(policy: string): unknown {
  try {
    return JSON.parse(policy) as unknown;
  } catch {
    return policy;
  }
}

function declaredStatementsRead(value: unknown, declared: unknown): boolean {
  const statements = (doc: unknown): unknown[] | undefined => {
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return undefined;
    const s = (doc as Record<string, unknown>)['Statement'];
    return s === undefined ? undefined : Array.isArray(s) ? s : [s];
  };
  const read = statements(value);
  const want = statements(declared);
  if (read === undefined || want === undefined) {
    return policyDocumentMatchesDeclared(value, declared);
  }
  return want.every((statement) =>
    read.some((entry) =>
      policyDocumentMatchesDeclared({ Statement: [entry] }, { Statement: [statement] })
    )
  );
}
