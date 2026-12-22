import {
  LambdaClient,
  PutFunctionEventInvokeConfigCommand,
  UpdateFunctionEventInvokeConfigCommand,
  DeleteFunctionEventInvokeConfigCommand,
  GetFunctionEventInvokeConfigCommand,
  GetFunctionCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import { getLogger } from '../../utils/logger.js';
import {
  canonicalLambdaFunctionName,
  lambdaFunctionNameForMask,
  sameLambdaFunctionAddress,
} from '../../utils/lambda-function-name.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { settleSharedSlot } from '../surviving-holders.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { replayWarn, requireConfigString } from '../config-shape.js';
import { packCompositeId, type CompositeIdOptions } from '../composite-id.js';
import type { CreateContext, UpdateContext } from '../../types/resource.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { isResourceNotFound, lambdaFunctionInRegion } from './orphan-absence-ids.js';
import {
  declaredFields,
  hasFields,
  movedRevertPutFields,
  restoredPutFields,
  updateFields,
  type ConfigFields,
} from './lambda-event-invoke-config-restore.js';

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export class LambdaEventInvokeConfigProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  private logger = getLogger().child('LambdaEventInvokeConfigProvider');
  readonly idempotentCreateTypes: ReadonlySet<string> = new Set(['AWS::Lambda::EventInvokeConfig']);

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::EventInvokeConfig',
      new Set([
        'FunctionName',
        'Qualifier',
        'MaximumEventAgeInSeconds',
        'MaximumRetryAttempts',
        'DestinationConfig',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
  }

  private operationSinks(
    maskSecrets: MaskerFn | undefined,
    pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
  ): MaskedLogSinks {
    return withDerivedNameMasks(this.logger, createMaskedLogSinks(this.logger, maskSecrets), pairs);
  }

  /**
   * AWS error text is persisted and names ARNs, so only its class reaches `build`. `build` runs
   * twice: keep it side-effect free and pass `cause`.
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

  /** Same shape as the Cloud Control primaryIdentifier. */
  private buildPhysicalId(
    logicalId: string,
    functionName: string,
    qualifier: string,
    options?: CompositeIdOptions
  ): string {
    return packCompositeId(
      'AWS::Lambda::EventInvokeConfig',
      logicalId,
      [
        { name: 'functionName', value: functionName },
        { name: 'qualifier', value: qualifier },
      ],
      options
    );
  }

  /**
   * If the function was replaced in this deploy, the id must name the new one, or drift and delete
   * hit the old.
   */
  private physicalIdAfterUpdate(
    logicalId: string,
    physicalId: string,
    properties: Record<string, unknown>,
    mask: MaskerFn
  ): string {
    const next = properties['FunctionName'];
    if (typeof next !== 'string') return physicalId;
    const { functionName: recorded, qualifier } = this.parsePhysicalId(physicalId);
    if (sameLambdaFunctionAddress(recorded, next)) return physicalId;
    const nextQualifier =
      typeof properties['Qualifier'] === 'string' ? properties['Qualifier'] : qualifier;
    return this.buildPhysicalId(logicalId, next, nextQualifier, { maskSecrets: mask });
  }

  /**
   * A bare name against an ARN leaves account and region open: confirm it is the same function
   * before the Put.
   */
  private async refuseRespellingToAnotherFunction(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    properties: Record<string, unknown>,
    log: MaskedLogSinks
  ): Promise<void> {
    const next = properties['FunctionName'];
    if (typeof next !== 'string') return;
    const { functionName: recorded } = this.parsePhysicalId(physicalId);
    if (recorded === next || !sameLambdaFunctionAddress(recorded, next)) return;
    const arnOf = async (functionName: string): Promise<string | undefined> => {
      try {
        const resp = await this.lambdaClient.send(
          new GetFunctionCommand({ FunctionName: functionName })
        );
        return resp.Configuration?.FunctionArn?.replace(/:\$LATEST$/, '');
      } catch (error) {
        throw this.wrapCaughtError(
          log.mask,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to update Lambda EventInvokeConfig ${logicalId}: could not resolve its ` +
                `FunctionName to confirm the re-spelling names the same function: ${text}`,
              resourceType,
              logicalId,
              physicalId,
              error instanceof Error ? error : undefined
            )
        );
      }
    };
    const [recordedArn, nextArn] = await Promise.all([arnOf(recorded), arnOf(next)]);
    if (recordedArn !== undefined && recordedArn === nextArn) return;
    throw markNonRetryable(
      new ProvisioningError(
        log.mask(
          `Refusing to update Lambda EventInvokeConfig ${logicalId} in place: its FunctionName ` +
            `now resolves to ${nextArn === undefined ? 'an unreadable function' : log.value(nextArn)}, ` +
            `not the function the recorded config is on ` +
            `(${recordedArn === undefined ? 'unreadable' : log.value(recordedArn)}). Nothing was changed.`
        ),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  private parsePhysicalId(physicalId: string): { functionName: string; qualifier: string } {
    const sep = physicalId.indexOf('|');
    if (sep === -1) {
      return { functionName: physicalId, qualifier: '$LATEST' };
    }
    return {
      functionName: physicalId.slice(0, sep),
      qualifier: physicalId.slice(sep + 1),
    };
  }

  private buildPutInput(
    properties: Record<string, unknown>,
    log: MaskedLogSinks,
    fields?: ConfigFields
  ): import('@aws-sdk/client-lambda').PutFunctionEventInvokeConfigCommandInput {
    const functionName = properties['FunctionName'] as string;
    // Warn, don't refuse: rollback replays state records through update().
    const qualifier = requireConfigString(
      properties['Qualifier'],
      '$LATEST',
      'AWS::Lambda::EventInvokeConfig Qualifier',
      { coerceNumber: true, onUnusable: (message) => log.warn(message) }
    );
    const input: import('@aws-sdk/client-lambda').PutFunctionEventInvokeConfigCommandInput = {
      FunctionName: functionName,
    };
    if (qualifier !== '$LATEST') input.Qualifier = qualifier;
    return { ...input, ...(fields ?? declaredFields(properties)) };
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
    context?: CreateContext
  ): { log: MaskedLogSinks; functionName: string; physicalId: string } {
    const desiredFunction = stringOrUndefined(properties['FunctionName']);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], desiredFunction],
      [
        properties['FunctionName'],
        desiredFunction === undefined ? undefined : lambdaFunctionNameForMask(desiredFunction),
      ],
      [properties['Qualifier'], stringOrUndefined(properties['Qualifier'])],
    ]);
    const functionName = properties['FunctionName'] as string;
    if (!functionName) {
      throw new ProvisioningError(
        `FunctionName is required for Lambda EventInvokeConfig ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    const qualifier = requireConfigString(
      properties['Qualifier'],
      '$LATEST',
      'AWS::Lambda::EventInvokeConfig Qualifier',
      { coerceNumber: true, ...replayWarn(log, context) }
    );

    // Build the id before the Put, so a refusal cannot leave applied config with no state record.
    const physicalId = this.buildPhysicalId(logicalId, functionName, qualifier, {
      maskSecrets: log.mask,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => log.warn(message),
      }),
    });
    return { log, functionName, physicalId };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { log, functionName, physicalId } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    log.debug(`Creating Lambda EventInvokeConfig ${logicalId}`);

    try {
      await this.lambdaClient.send(
        new PutFunctionEventInvokeConfigCommand(this.buildPutInput(properties, log))
      );
      log.debug(`Successfully created Lambda EventInvokeConfig ${logicalId}: ${physicalId}`);
      return { physicalId, attributes: {} };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Lambda EventInvokeConfig ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            functionName,
            cause
          )
      );
    }
  }

  private async putConfig(
    properties: Record<string, unknown>,
    log: MaskedLogSinks,
    fields: ConfigFields
  ): Promise<void> {
    await this.lambdaClient.send(
      new PutFunctionEventInvokeConfigCommand(this.buildPutInput(properties, log, fields))
    );
  }

  private async updateConfig(
    properties: Record<string, unknown>,
    log: MaskedLogSinks,
    fields: ConfigFields
  ): Promise<void> {
    await this.lambdaClient.send(
      new UpdateFunctionEventInvokeConfigCommand(this.buildPutInput(properties, log, fields))
    );
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // The previous side is needed too: a rotated secret's old plaintext appears in no current bag.
    const recorded = this.parsePhysicalId(physicalId);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], recorded.functionName],
      [previousProperties['FunctionName'], recorded.functionName],
      [properties['FunctionName'], lambdaFunctionNameForMask(recorded.functionName)],
      [previousProperties['FunctionName'], lambdaFunctionNameForMask(recorded.functionName)],
      [properties['Qualifier'], recorded.qualifier],
      [previousProperties['Qualifier'], recorded.qualifier],
      [properties['FunctionName'], stringOrUndefined(properties['FunctionName'])],
      [properties['Qualifier'], stringOrUndefined(properties['Qualifier'])],
    ]);
    log.debug(`Updating Lambda EventInvokeConfig ${logicalId}: ${physicalId}`);

    const handled =
      this.handledProperties.get('AWS::Lambda::EventInvokeConfig') ?? new Set<string>();
    const changedKeys = [...handled].filter(
      (key) =>
        JSON.stringify(properties[key] ?? null) !== JSON.stringify(previousProperties[key] ?? null)
    );
    if (changedKeys.length === 0) {
      return { physicalId, wasReplaced: false, attributes: {} };
    }

    await this.refuseRespellingToAnotherFunction(
      logicalId,
      resourceType,
      physicalId,
      properties,
      log
    );

    // Use the merging Update so omitted fields stay live, as in CloudFormation; full-replace Put
    // only for a moved function or rollback restore.
    const next = properties['FunctionName'];
    const moved =
      typeof next === 'string' && !sameLambdaFunctionAddress(recorded.functionName, next);
    const replay =
      context?.replayingState === true
        ? {
            restoredObservedProperties: context.restoredObservedProperties,
            warn: (message: string): void => log.warn(message),
            physicalId,
          }
        : undefined;
    const movedRevert =
      moved && replay !== undefined ? movedRevertPutFields(properties, replay) : undefined;
    if (moved && replay !== undefined && movedRevert === undefined) {
      return {
        physicalId: this.physicalIdAfterUpdate(logicalId, physicalId, properties, log.mask),
        wasReplaced: false,
        attributes: {},
      };
    }
    const restored = moved ? undefined : restoredPutFields(properties, previousProperties, replay);
    const merged = updateFields(properties, previousProperties);
    const written = moved ? (movedRevert ?? declaredFields(properties)) : (restored ?? merged);
    if (!hasFields(written)) {
      throw markNonRetryable(
        new ProvisioningError(
          `Cannot update Lambda EventInvokeConfig ${logicalId}: it declares none of ` +
            `DestinationConfig, MaximumEventAgeInSeconds and MaximumRetryAttempts, and AWS ` +
            `requires at least one (CloudFormation refuses this update too). Declare one, or ` +
            `remove the resource. Nothing was changed.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }

    if (
      !moved &&
      restored === undefined &&
      changedKeys.every((key) => properties[key] === undefined)
    ) {
      log.debug(`Lambda EventInvokeConfig ${logicalId}: removed fields keep their live values`);
      return { physicalId, wasReplaced: false, attributes: {} };
    }

    try {
      if (moved) {
        await this.putConfig(properties, log, written);
      } else if (restored !== undefined) {
        try {
          await this.putConfig(properties, log, restored);
        } catch (error) {
          // The snapshot may name a since-deleted destination: on InvalidParameterValueException
          // keep the live fields.
          if (!(error instanceof Error && error.name === 'InvalidParameterValueException')) {
            throw error;
          }
          log.warn(
            `Lambda EventInvokeConfig ${physicalId}: AWS refused the pre-deploy configuration ` +
              `cdkd recorded (${error.name}), so the live fields the failed deploy applied and ` +
              `the restored template does not declare stay.`
          );
          await this.updateConfig(properties, log, merged);
        }
      } else {
        try {
          await this.updateConfig(properties, log, merged);
        } catch (error) {
          if (!(error instanceof ResourceNotFoundException)) throw error;
          await this.putConfig(properties, log, declaredFields(properties));
        }
      }
      log.debug(`Successfully updated Lambda EventInvokeConfig ${logicalId}`);
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Lambda EventInvokeConfig ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
    // Keep outside the try: cdkd's own separator refusal must not be re-labelled as a retryable
    // AWS failure.
    return {
      physicalId: this.physicalIdAfterUpdate(logicalId, physicalId, properties, log.mask),
      wasReplaced: false,
      attributes: {},
    };
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting Lambda EventInvokeConfig ${logicalId}: ${physicalId}`);

    // A renamed construct leaves two records of one config: deleting could remove what the
    // survivor describes.
    const settled = await settleSharedSlot({
      label: 'Lambda EventInvokeConfig',
      logicalId,
      physicalId,
      resourceType,
      deletedProperties: properties,
      putBack: async (held) => {
        const log = this.operationSinks(context?.maskSecrets, []);
        assertRegionMatch(
          await this.lambdaClient.config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        try {
          await this.lambdaClient.send(
            new PutFunctionEventInvokeConfigCommand(this.buildPutInput(held, log))
          );
        } catch (error) {
          const cause = error instanceof Error ? error : undefined;
          const thrown = this.wrapCaughtError(
            log.mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to delete Lambda EventInvokeConfig ${logicalId}: putting back the surviving record's configuration: ${text}`,
                resourceType,
                logicalId,
                physicalId,
                cause
              )
          );
          throw error instanceof Error && error.name.includes('NotFound')
            ? markNotGone(thrown)
            : thrown;
        }
      },
      logger: this.logger,
    });
    if (settled !== 'delete') return;

    const { functionName, qualifier } = this.parsePhysicalId(physicalId);
    const deleteInput: import('@aws-sdk/client-lambda').DeleteFunctionEventInvokeConfigCommandInput =
      { FunctionName: functionName };
    if (qualifier !== '$LATEST') deleteInput.Qualifier = qualifier;

    try {
      await this.lambdaClient.send(new DeleteFunctionEventInvokeConfigCommand(deleteInput));
      this.logger.debug(`Successfully deleted Lambda EventInvokeConfig ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.lambdaClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          `Lambda EventInvokeConfig ${physicalId} does not exist, skipping deletion`
        );
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Lambda EventInvokeConfig ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means "already deleted"; don't let the wrapped class name
      // read as one.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- no attributes to fetch
  async getAttribute(
    _physicalId: string,
    _resourceType: string,
    _attributeName: string
  ): Promise<unknown> {
    return undefined;
  }

  getDriftReadbackKeys(): string[] {
    return ['DestinationConfig', 'MaximumEventAgeInSeconds', 'MaximumRetryAttempts'];
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const { functionName, qualifier } = this.parsePhysicalId(physicalId);
    let resp;
    try {
      const input: import('@aws-sdk/client-lambda').GetFunctionEventInvokeConfigCommandInput = {
        FunctionName: functionName,
      };
      if (qualifier !== '$LATEST') input.Qualifier = qualifier;
      resp = await this.lambdaClient.send(new GetFunctionEventInvokeConfigCommand(input));
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    // Always emit Qualifier, even $LATEST: state holds it, so omitting it shows phantom drift.
    const result: Record<string, unknown> = { FunctionName: functionName, Qualifier: qualifier };
    if (resp.MaximumEventAgeInSeconds !== undefined) {
      result['MaximumEventAgeInSeconds'] = resp.MaximumEventAgeInSeconds;
    }
    if (resp.MaximumRetryAttempts !== undefined) {
      result['MaximumRetryAttempts'] = resp.MaximumRetryAttempts;
    }
    const dest: Record<string, unknown> = {};
    if (resp.DestinationConfig?.OnSuccess?.Destination) {
      dest['OnSuccess'] = { Destination: resp.DestinationConfig.OnSuccess.Destination };
    }
    if (resp.DestinationConfig?.OnFailure?.Destination) {
      dest['OnFailure'] = { Destination: resp.DestinationConfig.OnFailure.Destination };
    }
    if (Object.keys(dest).length > 0) result['DestinationConfig'] = dest;

    return result;
  }

  /**
   * Cloud Control-era snapshots carry empty OnSuccess/OnFailure members that this readback never
   * emits.
   */
  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    const fn = properties['FunctionName'];
    const fnName = typeof fn === 'string' ? canonicalLambdaFunctionName(fn) : fn;
    const base = fnName === fn ? properties : { ...properties, FunctionName: fnName };
    const dest = properties['DestinationConfig'];
    if (dest === null || typeof dest !== 'object' || Array.isArray(dest)) return base;
    const members = dest as Record<string, unknown>;
    const empty = (key: string): boolean => {
      const m = members[key];
      return (
        m !== null &&
        typeof m === 'object' &&
        !Array.isArray(m) &&
        (m as Record<string, unknown>)['Destination'] == null
      );
    };
    const stripped = ['OnSuccess', 'OnFailure'].filter((key) => key in members && empty(key));
    if (stripped.length === 0) return base;
    const kept = Object.fromEntries(
      Object.entries(members).filter(([key]) => !stripped.includes(key))
    );
    const out = { ...base };
    if (Object.keys(kept).length === 0) delete out['DestinationConfig'];
    else out['DestinationConfig'] = kept;
    return out;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::EventInvokeConfig') return undefined;
    const [functionName, qualifier, ...extra] = physicalId.split('|');
    if (!functionName || !qualifier || extra.length > 0) return undefined;
    if (!lambdaFunctionInRegion(functionName, context.expectedRegion)) return undefined;
    return readAbsenceInRegion(
      this.lambdaClient,
      context.expectedRegion,
      async () => {
        await this.lambdaClient.send(
          new GetFunctionEventInvokeConfigCommand({
            FunctionName: functionName,
            ...(qualifier !== '$LATEST' && { Qualifier: qualifier }),
          })
        );
        return false;
      },
      isResourceNotFound
    );
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }
    return null;
  }
}
