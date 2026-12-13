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

/** `value` when it is a string, else `undefined` (a derived-name pair's name side). */
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * AWS Lambda EventInvokeConfig Provider
 *
 * Implements provisioning for AWS::Lambda::EventInvokeConfig (the async-invoke
 * configuration CDK synthesizes whenever a Function sets `maxEventAge`,
 * `retryAttempts`, or `onFailure` / `onSuccess` destinations).
 *
 * WHY an SDK provider instead of the Cloud Control fallback: the Lambda
 * API's own synchronous writes (`PutFunctionEventInvokeConfig` on create,
 * the merging `UpdateFunctionEventInvokeConfig` on update, go-to-k/cdkd#7538)
 * send only the members a template names. The Cloud Control UPDATE
 * path instead applies a JSON-patch read-modify-write, and Lambda's
 * EventInvokeConfig read handler returns an AWS-injected empty
 * `DestinationConfig.OnSuccess: {}` even when only `OnFailure` was configured.
 * That empty object then fails Cloud Control model validation on every UPDATE
 * (`#/DestinationConfig/OnSuccess: required key [Destination] not found`), so a
 * common daily pattern — an async Lambda with `onFailure` whose `maxEventAge`
 * or `retryAttempts` is later changed — was undeployable via the CC route.
 * The SDK calls send exactly the template's DestinationConfig members and
 * sidestep that model validation entirely.
 *
 * The physical id is the Cloud Control primaryIdentifier shape
 * `<FunctionName>|<Qualifier>` so import / migration stays consistent with the
 * prior CC-routed behavior.
 */
export class LambdaEventInvokeConfigProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  private logger = getLogger().child('LambdaEventInvokeConfigProvider');
  // go-to-k/cdkd#7141: one PutFunctionEventInvokeConfig keyed by the function
  // and qualifier, with the physical id built from them before the call.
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

  /**
   * The masked sinks ONE `create()` / `update()` logs and refuses through
   * (issue #2177, `.claude/rules/provider-masking.md`): `createMaskedLogSinks`
   * over the context's masker, extended by `withDerivedNameMasks` with `pairs`
   * -- each `[template value, name derived from it]`. The physical id
   * `<FunctionName>|<Qualifier>` embeds both template values verbatim, either
   * of which can be secret-derived. Built per call; never cached on the
   * provider, which serves concurrent resources.
   */
  private operationSinks(
    maskSecrets: MaskerFn | undefined,
    pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
  ): MaskedLogSinks {
    return withDerivedNameMasks(this.logger, createMaskedLogSinks(this.logger, maskSecrets), pairs);
  }

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDeniedException` names the
   * caller's assumed-role ARN. AWS's own text goes to `debug` through the
   * operation's masker, and the wrap is stamped `markRedactedCause`, so the
   * retry classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}). A cdkd-authored or
   * transport error keeps its text, masked (issue #2177), stamped only when the
   * mask changed it (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is
   * withheld like an AWS one, unstamped (it has no chain). The delete tests its
   * typed not-found before it wraps. A method, so `gen-update-wrap-coverage`
   * sees the catch that throws it as a wrap.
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

  /**
   * Compose the Cloud-Control-compatible compound physical id.
   */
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
   * The id the config is addressed by AFTER an in-place Put (issue #4118). A
   * re-spelling of the same function keeps `physicalId`. When the function
   * NAME itself moved -- the config was classified in place against the
   * PRE-deploy value of a `Ref` / `Fn::GetAtt` whose function is being
   * replaced in the same deploy -- the Put landed on the new function, so the
   * id must name it, or drift and a later delete address the old one.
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
    // Verbatim, as `create()` records it: an ARN's account and region are part
    // of what the id addresses. The separator refusal quotes the segment, so
    // it goes through the operation's masker (issue #2177).
    return this.buildPhysicalId(logicalId, next, nextQualifier, { maskSecrets: mask });
  }

  /**
   * Before an in-place Put onto a RE-SPELLED FunctionName (issue #4118):
   * confirm the new spelling resolves to the function the record addresses.
   * A bare name against an ARN leaves the ARN's account and region open, and
   * the diff classified the change in place on the name alone.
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
        // Each ARN embeds a function name the template may have resolved from
        // a secret: masked RAW, then the whole message (issue #2177).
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

  /**
   * Split a `<FunctionName>|<Qualifier>` physical id back into its parts.
   * Tolerates a bare function name (defaults the qualifier to `$LATEST`).
   * Splits on the FIRST `|`, which is unambiguous: a Lambda function name is
   * `[a-zA-Z0-9-_]+` and a function ARN contains no `|`, so the separator can
   * never appear inside the FunctionName segment.
   */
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
    // Shared by create() and update(), so this one WARNS: a rollback replays
    // through `update()` with a historical cdkd STATE record as the desired
    // bag, and refusing there could leave the resource un-rollbackable. The
    // create path refuses at its own call site before reaching this helper
    // (issue #1513). `coerceNumber` because an unquoted YAML `Qualifier: 1` is
    // a NUMBER today and deploys fine.
    //
    // Who reaches the warning: `create()` only on a replay (its own read runs
    // first and refuses on the template path), and `update()` on every caller.
    // The update arm KEEPS the warning on the template path too, decided when
    // the #3728 split was widened (issue #3740): `Qualifier` is createOnly (CFn
    // schema), so a changed value is a REPLACEMENT and never reaches
    // `update()`. A malformed value here is one the recorded configuration
    // already carries, and the only template edit that changes it replaces the
    // resource.
    const qualifier = requireConfigString(
      properties['Qualifier'],
      '$LATEST',
      'AWS::Lambda::EventInvokeConfig Qualifier',
      { coerceNumber: true, onUnusable: (message) => log.warn(message) }
    );
    const input: import('@aws-sdk/client-lambda').PutFunctionEventInvokeConfigCommandInput = {
      FunctionName: functionName,
    };
    // '$LATEST' is the API default; passing it is harmless but omit for clarity
    // when it is the unqualified target.
    if (qualifier !== '$LATEST') input.Qualifier = qualifier;
    // Only a `DestinationConfig` member that names a `Destination` is sent:
    // never an empty `{}`, the shape that fails the type's model validation.
    return { ...input, ...(fields ?? declaredFields(properties)) };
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

  /**
   * Every check `create()` makes on the bag before its first AWS call, and the
   * reads the create then uses.
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): { log: MaskedLogSinks; functionName: string; physicalId: string } {
    // Issue #2177: every create() line and failure goes through this one sink
    // set.
    const desiredFunction = stringOrUndefined(properties['FunctionName']);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], desiredFunction],
      // The bare name too: AWS may quote the function by name, not by ARN.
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

    // Refuse a `|` in either segment BEFORE `PutFunctionEventInvokeConfig`
    // runs (issue #1672). Neither is realistically pipe-capable — a Lambda
    // function NAME is `[a-zA-Z0-9-_]+`, a function ARN carries no `|`, and a
    // qualifier is a version number or an alias name — which is exactly the
    // premise `parsePhysicalId` already documents for splitting on the FIRST
    // separator. This makes that premise ENFORCED rather than assumed.
    // Computed before the call so a refusal cannot leave a configuration AWS
    // has already applied without a state record.
    const physicalId = this.buildPhysicalId(
      logicalId,
      functionName,
      qualifier,
      // A reverse-replacement rollback creates from a STATE record, so the
      // refusal downgrades to a warning, matching the `Qualifier` guard above.
      {
        // Issue #2176: the refusal QUOTES the offending segment value, on the
        // thrown arm (durable) and the warn arm (terminal) alike, so the masker
        // goes through unconditionally -- the operation's, which is identity on
        // the paths that have no context (issue #2177).
        maskSecrets: log.mask,
        ...(context?.replayingState === true && {
          onRefusal: (message: string) => log.warn(message),
        }),
      }
    );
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

  /**
   * `context` is read for its masker, `replayingState` and
   * `restoredObservedProperties` (issues #2177, #7538).
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // Issue #2177: every update() line and failure goes through this one sink
    // set. The recorded physical id carries the function and qualifier; either
    // side's template value being secret-derived makes the recorded segment a
    // needle (the previous side covers a rotated secret whose old plaintext is
    // in no bag of this deploy). Both can only over-mask.
    const recorded = this.parsePhysicalId(physicalId);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], recorded.functionName],
      [previousProperties['FunctionName'], recorded.functionName],
      // The bare name too: AWS may quote the function by name, not by ARN.
      [properties['FunctionName'], lambdaFunctionNameForMask(recorded.functionName)],
      [previousProperties['FunctionName'], lambdaFunctionNameForMask(recorded.functionName)],
      [properties['Qualifier'], recorded.qualifier],
      [previousProperties['Qualifier'], recorded.qualifier],
      [properties['FunctionName'], stringOrUndefined(properties['FunctionName'])],
      [properties['Qualifier'], stringOrUndefined(properties['Qualifier'])],
    ]);
    log.debug(`Updating Lambda EventInvokeConfig ${logicalId}: ${physicalId}`);

    // Diff-based no-op: `cdkd drift --revert` round-trips the observed snapshot
    // back through update() on a no-drift resource, leaving new === previous.
    // Skip the AWS call so the round-trip stays a logical no-op (matches the
    // Lambda URL / SNS / SQS provider pattern).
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

    // go-to-k/cdkd#7538: a field the desired bag omits keeps its live value,
    // as CloudFormation keeps it, so the write is a merging Update; Put (a
    // full replace) only onto a moved function or to put back a rollback's
    // pre-deploy reading (`lambda-event-invoke-config-restore.ts`).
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
    // A revert onto a moved function writes the restored function's whole
    // snapshot, or nothing when none is usable (its configuration is the one
    // the failed deploy never touched).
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
      // AWS refuses it ("You must specify at least one of error handling or
      // destination setting", measured), and so does CloudFormation when a
      // template removes all three.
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
      // Only removals: AWS keeps each removed field, so the Update would
      // resend unchanged values. Send nothing.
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
          // The snapshot can name a destination the restored record's own
          // deploy deleted (its removal kept the config live, as
          // CloudFormation does): keep the live fields instead.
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
          // No configuration to merge into (deleted out of band): nothing
          // live to keep, so write the declared one whole, as before.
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
    // Outside the `try`: its separator refusal is cdkd's own, so it must not be
    // re-labelled as an AWS failure nor stamped retryable by the wrap above.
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

    // go-to-k/cdkd#7372: `PutFunctionEventInvokeConfig` upserts the one
    // configuration of a function + qualifier, so a construct renamed (its new
    // logical id created before this one is deleted) leaves two records of
    // one configuration. Deleting it would remove what the surviving record
    // describes.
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this config is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /**
   * AWS::Lambda::EventInvokeConfig exposes no `Fn::GetAtt` return values, so
   * there is nothing to resolve. Present for interface completeness / orphan
   * rewrites.
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- no attributes to fetch
  async getAttribute(
    _physicalId: string,
    _resourceType: string,
    _attributeName: string
  ): Promise<unknown> {
    return undefined;
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(): string[] {
    // FunctionName and Qualifier come from the physical id.
    return ['DestinationConfig', 'MaximumEventAgeInSeconds', 'MaximumRetryAttempts'];
  }

  /**
   * Read the AWS-current async-invoke configuration in CFn-property shape for
   * `cdkd drift`. Surfaces only the keys cdkd writes; the AWS-injected empty
   * `DestinationConfig.OnSuccess: {}` is dropped so a config set with only
   * `OnFailure` does not show phantom drift.
   */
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

    // Emit Qualifier UNCONDITIONALLY (even the default '$LATEST'). CDK always
    // synthesizes `Qualifier: '$LATEST'` into the template for a base function,
    // so cdkd state stores it; the drift comparator walks state keys, so a
    // snapshot that omitted Qualifier would report phantom drift
    // (`'$LATEST'` vs undefined) on every `cdkd drift` for the most common
    // (base-function) async-invoke case. The qualifier is authoritative from
    // the physical id, so always surface it.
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
   * Strip a `DestinationConfig.OnSuccess` / `OnFailure` that names no
   * `Destination` from a drift comparison side, and `DestinationConfig`
   * itself once nothing is left (issue #4091). Cloud Control's read handler
   * injects those empty members, so an `observedProperties` bag captured
   * while the resource was on Cloud Control carries them, while this
   * provider's readback -- which reads a `'cc-broken'` record since the
   * exemption -- never does. CloudFormation refuses such a member in a
   * template, so stripping it drops nothing a user declared.
   */
  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    // A re-spelled FunctionName (name <-> unqualified ARN) names one function,
    // and the readback emits the NAME from the physical id (issue #4118).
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

  /**
   * go-to-k/cdkd#7977: whether no config is on `<FunctionName>|<Qualifier>`;
   * the function and qualifier are both in the id, so their not-found counts.
   */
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

  /**
   * Adopt an existing EventInvokeConfig into cdkd state.
   *
   * **Explicit override only.** The config attaches to a function/qualifier and
   * has no standalone identity or `aws:cdk:path` tag to look up. Users pass
   * `--resource <logicalId>=<FunctionName>|<Qualifier>`.
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }
    return null;
  }
}
