import {
  DeleteFunctionCommand,
  GetFunctionConfigurationCommand,
  GetFunctionScalingConfigCommand,
  PublishVersionCommand,
  PutFunctionScalingConfigCommand,
  PutRuntimeManagementConfigCommand,
  type LambdaClient,
  type UpdateRuntimeOn,
} from '@aws-sdk/client-lambda';
import { isDeepStrictEqual } from 'node:util';
import {
  RESOURCE_NOT_FOUND,
  type CreateContext,
  type ResourceCreateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceProvider,
  type ResourceUpdateResult,
  type UpdateContext,
} from '../../types/resource.js';
import { wrapMaskedAwsError } from '../../deployment/retryable-errors.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { configIntegerRefusal, requireConfigObject, requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import {
  provisionedConcurrency,
  putProvisionedConcurrency,
  readProvisionedConcurrency,
  recordedWithSkipped,
  assertArnInClientRegion,
  splitQualifiedArn,
  waitForVersionSettled,
} from './lambda-emulator-qualified.js';

const TYPE = 'AWS::Lambda::Version';
type Bag = Record<string, unknown>;

function optionalString(value: unknown, path: string): string | undefined {
  return value == null ? undefined : requireConfigString(value, '', path);
}

function runtimePolicy(
  value: unknown
): { UpdateRuntimeOn: UpdateRuntimeOn; RuntimeVersionArn?: string } | undefined {
  if (value == null) return undefined;
  const policy = requireConfigObject(value, 'RuntimePolicy');
  const on = requireConfigString(policy['UpdateRuntimeOn'], '', 'RuntimePolicy.UpdateRuntimeOn');
  if (!on) throw new Error('RuntimePolicy needs UpdateRuntimeOn.');
  const arn = optionalString(policy['RuntimeVersionArn'], 'RuntimePolicy.RuntimeVersionArn');
  return {
    UpdateRuntimeOn: on as UpdateRuntimeOn,
    ...(arn !== undefined && { RuntimeVersionArn: arn }),
  };
}

function scalingRefused(value: unknown): boolean {
  try {
    scalingConfig(value);
    return false;
  } catch {
    return true;
  }
}

function scalingConfig(
  value: unknown
): { MinExecutionEnvironments?: number; MaxExecutionEnvironments?: number } | undefined {
  if (value == null) return undefined;
  const config = requireConfigObject(value, 'FunctionScalingConfig');
  const out: { MinExecutionEnvironments?: number; MaxExecutionEnvironments?: number } = {};
  for (const key of ['MinExecutionEnvironments', 'MaxExecutionEnvironments'] as const) {
    const refusal = configIntegerRefusal(config, key, 'FunctionScalingConfig', 0);
    if (refusal !== undefined) throw new Error(refusal);
    if (config[key] != null) out[key] = Number(config[key]);
  }
  return out;
}

/** Emulator only: its Cloud Control returns a version id but publishes nothing. */
export class EmulatorLambdaVersionProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [
      TYPE,
      new Set([
        'FunctionName',
        'Description',
        'CodeSha256',
        'ProvisionedConcurrencyConfig',
        'RuntimePolicy',
        'FunctionScalingConfig',
      ]) as ReadonlySet<string>,
    ],
  ]);

  private readonly logger = getLogger().child('EmulatorLambdaVersionProvider');

  private client(): LambdaClient {
    return getAwsClients().lambda;
  }

  private wrapCallError(
    op: 'create' | 'update' | 'delete',
    context: CreateContext | UpdateContext | DeleteContext | undefined,
    error: unknown,
    logicalId: string,
    physicalId: string
  ): ProvisioningError {
    return wrapMaskedAwsError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to ${op} ${logicalId}: ${text}`,
          TYPE,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }

  private read(
    logicalId: string,
    p: Bag,
    stateBorne = false
  ): {
    functionName: string;
    description: string | undefined;
    codeSha256: string | undefined;
    concurrency: number | undefined;
    runtime: ReturnType<typeof runtimePolicy>;
    scaling: ReturnType<typeof scalingConfig>;
    skipped: string[];
  } {
    const functionName = requireConfigString(p['FunctionName'], '', 'FunctionName');
    if (!functionName.trim()) throw new Error(`${TYPE} needs FunctionName.`);
    const skipped: string[] = [];
    const optional = <T>(key: string, parse: (value: unknown) => T): T | undefined => {
      try {
        return parse(p[key]);
      } catch (error) {
        if (!stateBorne) throw error;
        skipped.push(key);
        this.logger.warn(
          safeMsg`${logicalId}: the recorded ${key} is unusable (${describeAwsFailure(error).detail}), so it is left out.`
        );
        return undefined;
      }
    };
    return {
      functionName,
      description: optional('Description', (v) => optionalString(v, 'Description')),
      codeSha256: optional('CodeSha256', (v) => optionalString(v, 'CodeSha256')),
      concurrency: optional('ProvisionedConcurrencyConfig', provisionedConcurrency),
      runtime: optional('RuntimePolicy', runtimePolicy),
      scaling: optional('FunctionScalingConfig', scalingConfig),
      skipped,
    };
  }

  refuseCreate(logicalId: string, _type: string, p: Bag, context?: CreateContext): void {
    this.read(logicalId, p, context?.replayingState === true);
  }

  /**
   * Do not delete the version on a later failure: PublishVersion returns the same one for
   * unchanged code, maybe another record's.
   */
  async create(
    logicalId: string,
    _type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const req = this.read(logicalId, p, context?.replayingState === true);
    const mask = maskerOrIdentity(context?.maskSecrets);
    let physicalId = req.functionName;
    try {
      const out = await this.client().send(
        new PublishVersionCommand({
          FunctionName: req.functionName,
          ...(req.description !== undefined && { Description: req.description }),
          ...(req.codeSha256 !== undefined && { CodeSha256: req.codeSha256 }),
        })
      );
      if (!out.FunctionArn || !out.Version) {
        throw new Error('PublishVersion returned no version ARN.');
      }
      physicalId = out.FunctionArn;
      await waitForVersionSettled(this.client(), out.FunctionArn, mask);
      if (req.runtime !== undefined) {
        await this.client().send(
          new PutRuntimeManagementConfigCommand({
            FunctionName: req.functionName,
            Qualifier: out.Version,
            ...req.runtime,
          })
        );
      }
      if (req.concurrency !== undefined) {
        await putProvisionedConcurrency(
          this.client(),
          req.functionName,
          out.Version,
          req.concurrency,
          mask
        );
      }
      if (req.scaling !== undefined) {
        await this.client().send(
          new PutFunctionScalingConfigCommand({
            FunctionName: req.functionName,
            Qualifier: out.Version,
            FunctionScalingConfig: req.scaling,
          })
        );
        await waitForVersionSettled(this.client(), out.FunctionArn, mask);
      }
      const effectiveProperties = recordedWithSkipped(p, req.skipped);
      return {
        physicalId: out.FunctionArn,
        attributes: { Version: out.Version, FunctionArn: out.FunctionArn },
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      throw this.wrapCallError('create', context, error, logicalId, physicalId);
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    _type: string,
    p: Bag,
    previous: Bag,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.client().config.region() : undefined,
      context?.expectedRegion,
      TYPE,
      logicalId,
      physicalId,
      'pre-update'
    );
    const desired = p['FunctionScalingConfig'];
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    if (
      isDeepStrictEqual(desired, previous['FunctionScalingConfig']) &&
      !(stateBorne && desired != null && scalingRefused(desired))
    ) {
      return { physicalId, wasReplaced: false };
    }
    const split = splitQualifiedArn(physicalId);
    if (!split) throw new Error(safeMsg`${logicalId}: ${physicalId} is not a Lambda version ARN.`);
    await assertArnInClientRegion(this.client(), physicalId, `Lambda version ${logicalId}`);
    // A removed block is reset to Lambda's default by sending an empty config.
    let scaling: NonNullable<ReturnType<typeof scalingConfig>>;
    try {
      scaling = scalingConfig(desired) ?? {};
    } catch (error) {
      if (!stateBorne) throw error;
      this.logger.warn(
        safeMsg`${logicalId}: the recorded FunctionScalingConfig is unusable (${describeAwsFailure(error).detail}), so the version keeps the scaling it has.`
      );
      return {
        physicalId,
        wasReplaced: false,
        sentNothing: true,
        effectiveProperties: recordedWithSkipped(
          p,
          ['FunctionScalingConfig'],
          await this.keptScaling(split, previous['FunctionScalingConfig'])
        )!,
      };
    }
    try {
      await this.client().send(
        new PutFunctionScalingConfigCommand({
          FunctionName: split.functionArn,
          Qualifier: split.qualifier,
          FunctionScalingConfig: scaling,
        })
      );
      await waitForVersionSettled(
        this.client(),
        physicalId,
        maskerOrIdentity(context?.maskSecrets)
      );
      return { physicalId, wasReplaced: false };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  private async keptScaling(
    split: { functionArn: string; qualifier: string },
    prev: unknown
  ): Promise<Bag> {
    if (prev == null) return {};
    try {
      scalingConfig(prev);
      return { FunctionScalingConfig: prev };
    } catch {
      try {
        const out = await this.client().send(
          new GetFunctionScalingConfigCommand({
            FunctionName: split.functionArn,
            Qualifier: split.qualifier,
          })
        );
        const live = out.AppliedFunctionScalingConfig ?? out.RequestedFunctionScalingConfig;
        return live === undefined ? {} : { FunctionScalingConfig: { ...live } };
      } catch (error) {
        this.logger.debug(
          safeMsg`the live FunctionScalingConfig could not be read (${describeAwsFailure(error).summary}); the record leaves it out.`
        );
        return {};
      }
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    _properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    try {
      assertRegionMatch(
        context?.expectedRegion ? await this.client().config.region() : undefined,
        context?.expectedRegion,
        TYPE,
        logicalId,
        physicalId,
        'pre-delete'
      );
    } catch (error) {
      throw markNotGone(error);
    }
    if (!/^\d+$/.test(splitQualifiedArn(physicalId)?.qualifier ?? '')) {
      throw markNotGone(
        new ProvisioningError(
          safeMsg`Failed to delete ${logicalId}: its physical id is not a Lambda version ARN, so cdkd cannot address the version.`,
          TYPE,
          logicalId,
          physicalId
        )
      );
    }
    try {
      await assertArnInClientRegion(this.client(), physicalId, `Lambda version ${logicalId}`);
    } catch (error) {
      throw markNotGone(error);
    }
    try {
      await this.client().send(new DeleteFunctionCommand({ FunctionName: physicalId }));
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return;
      throw markNotGone(this.wrapCallError('delete', context, error, logicalId, physicalId));
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return ['FunctionName', 'ProvisionedConcurrencyConfig'];
  }

  /** Read `Description` only when declared: a version otherwise takes the function's description. */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    const split = splitQualifiedArn(physicalId);
    if (!split) return undefined;
    let config;
    try {
      config = await this.client().send(
        new GetFunctionConfigurationCommand({ FunctionName: physicalId })
      );
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const result: Bag = { FunctionName: properties?.['FunctionName'] ?? config.FunctionName };
    if (properties?.['Description'] != null) result['Description'] = config.Description ?? '';
    if (properties?.['CodeSha256'] != null && config.CodeSha256 !== undefined) {
      result['CodeSha256'] = config.CodeSha256;
    }
    const concurrency = await readProvisionedConcurrency(
      this.client(),
      split.functionArn,
      split.qualifier
    );
    if (concurrency !== undefined) result['ProvisionedConcurrencyConfig'] = concurrency;
    return result;
  }

  getDriftUnknownPaths(): string[] {
    return ['RuntimePolicy', 'FunctionScalingConfig'];
  }

  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== TYPE) return undefined;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, /^function:[^:]+:\d+$/)) {
      return undefined;
    }
    const lambda = this.client();
    return readAbsenceInRegion(
      lambda,
      context.expectedRegion,
      async () => {
        const out = await lambda.send(
          new GetFunctionConfigurationCommand({ FunctionName: physicalId })
        );
        return out.FunctionArn === undefined || out.FunctionArn === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, null);
    if (!id || !/^\d+$/.test(splitQualifiedArn(id)?.qualifier ?? '')) return null;
    try {
      const out = await this.client().send(
        new GetFunctionConfigurationCommand({ FunctionName: id })
      );
      if (out.FunctionArn !== id || out.Version !== splitQualifiedArn(id)?.qualifier) return null;
      return {
        physicalId: out.FunctionArn,
        attributes: { Version: out.Version, FunctionArn: out.FunctionArn },
      };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
