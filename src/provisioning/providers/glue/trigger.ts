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

/**
 * go-to-k/cdkd#5487: the top-level keys `UpdateTrigger`'s `TriggerUpdate`
 * carries, each marked unsettled before the call when it changes.
 */
const TRIGGER_UPDATE_KEYS = [
  'Description',
  'Schedule',
  'Actions',
  'Predicate',
  'EventBatchingCondition',
] as const;

/** {@link GlueProvider}'s `wrapMaskedError` (issue #4244). */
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

/** The main create's client (issue #4639); see {@link newGlueClients}. */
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

/** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
export function triggerCreatePreflight(
  this: GlueTriggerProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  // go-to-k/cdkd#5095, as the Glue job's create.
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
  // go-to-k/cdkd#4073: a malformed Tags is refused before any call.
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
  // Issue #2177: ONE masked sink per operation, every bag value masked RAW.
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
  // Issue #2177 -- the recorded name is a needle too after a rotated secret.
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    previousNamePairs(physicalId, [previousProperties?.['Name']])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Trigger ${logicalId}: ${v(physicalId)}`);
  // go-to-k/cdkd#4073: a malformed desired Tags is refused before any call,
  // so a doomed update never deactivates the trigger.
  desiredGlueTags(properties['Tags'], resourceType, logicalId, physicalId);
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  try {
    // Glue requires the trigger be DEACTIVATED before UpdateTrigger. Read the
    // current state to decide whether we need to stop+restart.
    let active = false;
    try {
      const cur = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
      active = cur.Trigger?.State === 'ACTIVATED';
    } catch (err) {
      // Nothing stopped yet: a deadline stop ends the update here.
      rethrowIfDeadlineStopped(err);
      // If GetTrigger fails for any reason other than NotFound, fall
      // through and let UpdateTrigger surface a clear AWS error.
      if (!(err instanceof EntityNotFoundException)) {
        log.debug(
          `GetTrigger pre-check failed for ${v(physicalId)}; continuing anyway: ${
            describeAwsFailure(err).detail
          }`
        );
      }
    }

    // A full replace: a field left out here is CLEARED on AWS, which is how a
    // property removed from the template is reset, as CloudFormation does for
    // Description and EventBatchingCondition (issue #1160). Never fill an
    // absent field from `previousProperties`.
    // go-to-k/cdkd#7029: a revert's read-back placeholders mean "unset" too.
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
            // The class at default level, AWS's text (which can name the
            // caller) at debug only (go-to-k/cdkd#2319).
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
 * go-to-k/cdkd#5487: while the trigger reads ACTIVATING, DEACTIVATING,
 * CREATING or UPDATING, an unsettled key other than `Tags` is still
 * changing. A failed read keeps every name, which only costs the next deploy
 * a re-send.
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
    // go-to-k/cdkd#7269: a throttle is thrown, for the caller to ask again.
    rethrowIfThrottled(error);
    return names;
  }
}

/**
 * What {@link triggerReadCurrentState} emits for a member `GetTrigger` does
 * not return (go-to-k/cdkd#7029). A test pins this table to the read-back.
 */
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
      // Inconclusive read — keep polling until the budget is gone.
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
  // go-to-k/cdkd#2613: the physical id is a NAME, so a client in another
  // region than the state record would delete a same-named
  // trigger cdkd does not manage. Refuse before any call, not only
  // on NotFound; the client's region is resolved only when there is one
  // to compare with.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  // go-to-k/cdkd#4946: set once a stop is sent, so a refused
  // `DeleteTrigger` is never read as a whole (still firing) survivor.
  let stripped = false;
  try {
    // An ACTIVATED scheduled / conditional trigger should be stopped before
    // deletion so a firing trigger does not race the delete.
    try {
      const cur = await this.getClient().send(new GetTriggerCommand({ Name: physicalId }));
      if (cur.Trigger?.State === 'ACTIVATED') {
        // Before the stop: its failure is swallowed below and may have landed,
        // unless AWS refused it by name (then nothing changed).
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
      // Pre-check is best-effort; if it fails for anything other than NotFound
      // (which DeleteTrigger handles below) let DeleteTrigger surface the error.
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
    // The wrap names an AWS failure by its CLASS, and the delete classifiers
    // read `NotFoundException` in a message as "already deleted": only the
    // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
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

  // Predicate.Conditions[]: AWS preserves the array order on read; we
  // surface entries as-is since cdkd state holds the same shape.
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

/** The trigger ARN `TagResource` / `UntagResource` target. */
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
  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys: (): readonly string[] => TRIGGER_KEYS,
  waitForTriggerDeactivated,
  refuseCreate: triggerCreatePreflight,
  readResourceAbsence: triggerReadResourceAbsence,
};
