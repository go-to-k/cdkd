import {
  GlueClient,
  CreateTriggerCommand,
  UpdateTriggerCommand,
  DeleteTriggerCommand,
  GetTriggerCommand,
  StartTriggerCommand,
  StopTriggerCommand,
  EntityNotFoundException,
  type TriggerUpdate,
  type Action as TriggerAction,
  type Predicate,
  type Condition as TriggerCondition,
  type EventBatchingCondition,
} from '@aws-sdk/client-glue';
import { STSClient } from '@aws-sdk/client-sts';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isRefusedByName, markDeleteStarted } from '../../delete-started.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  type CreateContext,
  type ResourceCreateResult,
  type ResourceUpdateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type UpdateContext,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { markNotGone } from '../../not-gone.js';
import { generatedNameFor } from '../../resource-name.js';
import type { GlueTriggerProvider } from '../glue-provider.js';
import {
  wrapGlueError,
  newGlueClients,
  glueOperationSinks,
  secretNamePairs,
  previousNamePairs,
} from './names.js';
import {
  desiredGlueTags,
  applyGlueTagDiff,
  TRIGGER_DEACTIVATE_MAX_ATTEMPTS,
  sleep,
  TRIGGER_DEACTIVATE_POLL_INTERVAL_MS,
  pickDefined,
  fetchGlueTags,
  buildGlueResourceArn,
  withoutReadbackPlaceholders,
} from './shared.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import {
  rethrowIfDeadlineStopped,
  runSwap,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { triggerReadResourceAbsence } from './absence.js';
import { TRIGGER_KEYS } from './readback-keys.js';

/** Must match the keys UpdateTrigger's TriggerUpdate carries. */
const TRIGGER_UPDATE_KEYS = [
  'Description',
  'Schedule',
  'Actions',
  'Predicate',
  'EventBatchingCondition',
] as const;

export function triggerWrapMaskedError(
  this: GlueTriggerProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  return wrapGlueError(mask, (message) => this.logger.debug(message), error, build);
}

export function triggerGetClient(this: GlueTriggerProvider): GlueClient {
  if (!this.client) {
    ({ client: this.client, createClient: this.createClient } = newGlueClients(
      this.providerRegion
    ));
  }
  return this.client;
}

export function triggerGetCreateClient(this: GlueTriggerProvider): GlueClient {
  this.getClient();
  return this.createClient as GlueClient;
}

export function triggerGetStsClient(this: GlueTriggerProvider): STSClient {
  if (!this.stsClient) {
    this.stsClient = new STSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.stsClient;
}

export function triggerCreatePreflight(
  this: GlueTriggerProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const name =
    (properties['Name'] as string | undefined) ?? generatedNameFor('AWS::Glue::Trigger', logicalId);
  const type = properties['Type'] as string | undefined;
  const actions = properties['Actions'] as TriggerAction[] | undefined;
  if (!type) {
    throw new ProvisioningError(
      `Type is required for Glue Trigger ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  if (!actions) {
    throw new ProvisioningError(
      `Actions is required for Glue Trigger ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const tags = desiredGlueTags(properties['Tags'], resourceType, logicalId);
  return { name, type, actions, tags };
}

export async function triggerCreate(
  this: GlueTriggerProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    secretNamePairs([properties['Name']])
  );
  const { value: v } = log;
  log.debug(`Creating Glue Trigger ${logicalId}`);
  const { name, type, actions, tags } = triggerCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  try {
    await this.getCreateClient().send(
      new CreateTriggerCommand({
        Name: name,
        Type: type as 'SCHEDULED' | 'CONDITIONAL' | 'ON_DEMAND' | 'EVENT',
        Actions: actions,
        ...(properties['Schedule'] !== undefined && {
          Schedule: properties['Schedule'] as string,
        }),
        ...(properties['Predicate'] !== undefined && {
          Predicate: properties['Predicate'] as Predicate,
        }),
        ...(properties['Description'] !== undefined && {
          Description: properties['Description'] as string,
        }),
        ...(properties['StartOnCreation'] !== undefined && {
          StartOnCreation: properties['StartOnCreation'] as boolean,
        }),
        ...(properties['WorkflowName'] !== undefined && {
          WorkflowName: properties['WorkflowName'] as string,
        }),
        ...(properties['EventBatchingCondition'] !== undefined && {
          EventBatchingCondition: properties['EventBatchingCondition'] as EventBatchingCondition,
        }),
        ...(tags && { Tags: tags }),
      })
    );
    log.debug(`Successfully created Glue Trigger ${logicalId}: ${v(name)}`);
    return { physicalId: name, attributes: {} };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Glue Trigger ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function triggerUpdate(
  this: GlueTriggerProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    previousNamePairs(physicalId, [previousProperties?.['Name']])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Trigger ${logicalId}: ${v(physicalId)}`);
  // Refuse before any call so a doomed update never deactivates the trigger.
  desiredGlueTags(properties['Tags'], resourceType, logicalId, physicalId);
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  try {
    // Glue requires a trigger to be deactivated before UpdateTrigger.
    let active = false;
    try {
      const cur = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
      active = cur.Trigger?.State === 'ACTIVATED';
    } catch (err) {
      // Nothing stopped yet: a deadline stop ends the update here.
      rethrowIfDeadlineStopped(err);
      if (!(err instanceof EntityNotFoundException)) {
        log.debug(
          `GetTrigger pre-check failed for ${v(physicalId)}; continuing anyway: ${
            describeAwsFailure(err).detail
          }`
        );
      }
    }

    // UpdateTrigger is a full replace that clears omitted fields; never fill them from
    // previousProperties.
    const sent = withoutReadbackPlaceholders(
      properties,
      TRIGGER_READBACK_PLACEHOLDERS,
      context?.desiredFromAwsReadback
    );
    const update: TriggerUpdate = {
      ...(sent['Description'] !== undefined && {
        Description: sent['Description'] as string,
      }),
      ...(sent['Schedule'] !== undefined && {
        Schedule: sent['Schedule'] as string,
      }),
      ...(sent['Actions'] !== undefined && {
        Actions: sent['Actions'] as TriggerAction[],
      }),
      ...(sent['Predicate'] !== undefined && {
        Predicate: sent['Predicate'] as Predicate,
      }),
      ...(sent['EventBatchingCondition'] !== undefined && {
        EventBatchingCondition: sent['EventBatchingCondition'] as EventBatchingCondition,
      }),
    };
    for (const key of TRIGGER_UPDATE_KEYS) {
      if (JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])) {
        markUnsettled(key);
      }
    }
    const sendUpdate = (): Promise<unknown> =>
      this.getClient().send(new UpdateTriggerCommand({ Name: physicalId, TriggerUpdate: update }));
    if (!active) {
      throwIfDeadlineExpired();
      await sendUpdate();
    } else {
      // Glue requires the trigger be DEACTIVATED before UpdateTrigger, and a
      // stopped trigger is started again whatever the update did
      // (go-to-k/cdkd#8837: past the deadline too). StopTrigger is async:
      // UpdateTrigger fails until it leaves ACTIVATED, and so does the
      // StartTrigger restoring it, so both wait for that first. The update's
      // own error wins over a failed re-activation, which is warned; a
      // re-activation failing after a successful update surfaces (the trigger
      // really is stuck deactivated then).
      let restartSent = false;
      // Seen DEACTIVATED: a failed UpdateTrigger leaves it so, with no re-read.
      let settled = false;
      await runSwap({
        what: `Glue Trigger ${physicalId} update`,
        first: async (accepted) => {
          await this.getClient().send(new StopTriggerCommand({ Name: physicalId }));
          accepted();
        },
        second: async () => {
          if (!(await this.waitForTriggerDeactivated(physicalId))) {
            throw new Error(
              `the trigger did not settle to DEACTIVATED after StopTrigger, which UpdateTrigger needs`
            );
          }
          settled = true;
          await sendUpdate();
          restartSent = true;
          await this.getClient().send(new StartTriggerCommand({ Name: physicalId }));
        },
        recover: async () => {
          if (restartSent) return;
          try {
            if (!settled && !(await this.waitForTriggerDeactivated(physicalId))) {
              throw new Error('the trigger did not settle to DEACTIVATED');
            }
            await this.getClient().send(new StartTriggerCommand({ Name: physicalId }));
          } catch (restartError) {
            // Gone: nothing to re-activate; the update's own error says so.
            if (restartError instanceof EntityNotFoundException) return;
            const restartFailure = describeAwsFailure(restartError);
            log.warn(
              `Failed to re-activate Glue Trigger ${v(physicalId)} after a failed update: ${restartFailure.summary}`
            );
            if (restartFailure.redacted) {
              log.debug(
                `Failed to re-activate Glue Trigger ${v(physicalId)} after a failed update: ${restartFailure.detail}`
              );
            }
          }
        },
      });
    }

    await applyGlueTagDiff(
      this.getClient(),
      () => this.resourceArn(physicalId),
      previousProperties['Tags'],
      properties['Tags'],
      resourceType,
      logicalId,
      log.warn,
      {
        forceUpsert: context?.unsettledProperties?.has('Tags') === true,
        beforeWrite: () => markUnsettled('Tags'),
      }
    );

    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Glue Trigger ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * In a transitional state, unsettled keys other than Tags are still changing. A failed read keeps
 * every name.
 */
export async function triggerUnsettledInTransition(
  this: GlueTriggerProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  try {
    const state = (await this.getClient().send(new GetTriggerCommand({ Name: physicalId }))).Trigger
      ?.State;
    return state === 'ACTIVATING' ||
      state === 'DEACTIVATING' ||
      state === 'CREATING' ||
      state === 'UPDATING'
      ? new Set([...names].filter((name) => name !== 'Tags'))
      : new Set();
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

export const TRIGGER_READBACK_PLACEHOLDERS: Readonly<Record<string, unknown>> = {
  Schedule: '',
  Description: '',
  Predicate: {},
  EventBatchingCondition: {},
};

/**
 * Poll GetTrigger until the trigger has settled out of the ACTIVATED state
 * (StopTrigger is async): DEACTIVATED or CREATED (`true`). A trigger still
 * ACTIVATING, DEACTIVATING or UPDATING keeps it polling, since both
 * UpdateTrigger and StartTrigger fail on one (go-to-k/cdkd#8837). `false` once
 * the attempt budget is exhausted: the delete then proceeds anyway, the update
 * refuses. A trigger gone throws AWS's `EntityNotFoundException`, so a caller
 * reports it as not found.
 */
export async function waitForTriggerDeactivated(
  this: GlueTriggerProvider,
  physicalId: string
): Promise<boolean> {
  for (let attempt = 0; attempt < TRIGGER_DEACTIVATE_MAX_ATTEMPTS; attempt++) {
    try {
      const cur = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
      const state = cur.Trigger?.State;
      if (state === 'DEACTIVATED' || state === 'CREATED') return true;
    } catch (err) {
      if (err instanceof EntityNotFoundException) throw err;
    }
    await sleep(TRIGGER_DEACTIVATE_POLL_INTERVAL_MS);
  }
  return false;
}

export async function triggerDelete(
  this: GlueTriggerProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Glue Trigger ${logicalId}: ${physicalId}`);
  // The id is a name: check the region before any call, or a same-named trigger elsewhere gets
  // deleted.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  let stripped = false;
  try {
    try {
      const cur = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
      if (cur.Trigger?.State === 'ACTIVATED') {
        // Set before the stop: a failed StopTrigger is swallowed and may still have landed.
        stripped = true;
        try {
          await this.getClient().send(new StopTriggerCommand({ Name: physicalId }));
        } catch (stopError) {
          if (isRefusedByName(stopError)) stripped = false;
          throw stopError;
        }
        await this.waitForTriggerDeactivated(physicalId);
      }
    } catch (err) {
      if (!(err instanceof EntityNotFoundException)) {
        this.logger.debug(
          `GetTrigger pre-delete check failed for ${physicalId}; continuing: ${
            describeAwsFailure(err).detail
          }`
        );
      }
    }
    await this.getClient().send(new DeleteTriggerCommand({ Name: physicalId }));
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Glue Trigger ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const wrapped = this.wrapMaskedError(
      context?.maskSecrets ?? ((text: string) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Trigger ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` as already deleted; only the typed not-found above means
    // gone.
    const failure =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(wrapped) : wrapped;
    throw stripped ? markDeleteStarted(failure) : failure;
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function triggerGetAttribute(
  this: GlueTriggerProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'Ref' || attributeName === 'Name') {
    return physicalId;
  }
  return undefined;
}

export async function triggerReadCurrentState(
  this: GlueTriggerProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let trig;
  try {
    const resp = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
    trig = resp.Trigger;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!trig) return undefined;

  const result: Record<string, unknown> = {
    Name: trig.Name ?? physicalId,
    Type: trig.Type ?? '',
    Schedule: trig.Schedule ?? '',
    Description: trig.Description ?? '',
    WorkflowName: trig.WorkflowName ?? '',
    Actions: (trig.Actions ?? []).map((a) => pickDefined(a as unknown as Record<string, unknown>)),
    Predicate: trig.Predicate
      ? {
          Logical: trig.Predicate.Logical ?? '',
          Conditions: (trig.Predicate.Conditions ?? []).map((c: TriggerCondition) =>
            pickDefined(c as unknown as Record<string, unknown>)
          ),
        }
      : {},
    EventBatchingCondition: trig.EventBatchingCondition
      ? pickDefined(trig.EventBatchingCondition as unknown as Record<string, unknown>)
      : {},
  };
  result['Tags'] = await fetchGlueTags(
    this.getClient(),
    this.getStsClient(),
    'trigger',
    trig.Name ?? physicalId,
    this.cachedAccountId,
    this.logger
  );
  return result;
}

export function triggerResourceArn(this: GlueTriggerProvider, physicalId: string): Promise<string> {
  return buildGlueResourceArn(
    this.getClient(),
    this.getStsClient(),
    'trigger',
    physicalId,
    this.cachedAccountId
  );
}

export async function triggerImport(
  this: GlueTriggerProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicitName = input.knownPhysicalId ?? (input.properties['Name'] as string | undefined);
  if (!explicitName) return null;
  try {
    await this.getClient().send(new GetTriggerCommand({ Name: explicitName }));
    return { physicalId: explicitName, attributes: {} };
  } catch (err) {
    if (err instanceof EntityNotFoundException) return null;
    throw err;
  }
}

export const triggerMethods = {
  getDriftReadbackKeys: (): readonly string[] => TRIGGER_KEYS,
  waitForTriggerDeactivated,
  refuseCreate: triggerCreatePreflight,
  readResourceAbsence: triggerReadResourceAbsence,
};
