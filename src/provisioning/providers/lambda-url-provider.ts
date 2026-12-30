import {
  LambdaClient,
  CreateFunctionUrlConfigCommand,
  DeleteFunctionUrlConfigCommand,
  GetFunctionUrlConfigCommand,
  UpdateFunctionUrlConfigCommand,
  ResourceNotFoundException,
  type FunctionUrlAuthType,
  type InvokeMode,
} from '@aws-sdk/client-lambda';
import { readCopyIdentityInRegion } from '../recreated-copy-identity.js';
import { identityTimestamp } from '../../deployment/recorded-identity-attributes.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import { getLogger } from '../../utils/logger.js';
import { lambdaFunctionNameForMask } from '../../utils/lambda-function-name.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { LambdaCreateClientCache } from './lambda-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { clearOnUpdateRemoval } from '../update-removal.js';
import { replayWarn, requireConfigString } from '../config-shape.js';
import { definedAttributes } from '../attribute-map.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

const LAMBDA_URL_READBACK_KEYS: readonly string[] = ['AuthType', 'Cors', 'InvokeMode'];

export class LambdaUrlProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  /** `CreateFunctionUrlConfig` must use this client, which refuses the SDK retry of a 5xx. */
  private readonly createClient = new LambdaCreateClientCache(() => this.lambdaClient);
  private logger = getLogger().child('LambdaUrlProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::Url',
      new Set(['TargetFunctionArn', 'AuthType', 'Qualifier', 'InvokeMode', 'Cors']),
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
   * A method so gen-update-wrap-coverage sees the wrap. `build` runs twice: keep it side-effect
   * free and thread `error` as `cause`.
   */
  private wrapMaskedError(
    log: MaskedLogSinks,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(log.mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
    log.debug(build(log.mask(failure.detail)).message);
    return markRedactedCause(
      build(`${log.mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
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
    context?: CreateContext
  ): { log: MaskedLogSinks; targetFunctionArn: string; authType: FunctionUrlAuthType } {
    const targetFunctionArn = properties['TargetFunctionArn'] as string;
    const log = this.operationSinks(context?.maskSecrets, [
      [targetFunctionArn, typeof targetFunctionArn === 'string' ? targetFunctionArn : undefined],
      [
        targetFunctionArn,
        typeof targetFunctionArn === 'string'
          ? lambdaFunctionNameForMask(targetFunctionArn)
          : undefined,
      ],
    ]);

    if (!targetFunctionArn) {
      throw new ProvisioningError(
        `TargetFunctionArn is required for Lambda URL ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    // Never default a blank AuthType to 'NONE' (a PUBLIC URL). Only a state replay may default an
    // absent or malformed one, with a warning.
    if (context?.replayingState !== true && properties['AuthType'] === undefined) {
      // cfn-verdict: lambda-url-auth-type (dated in scripts/cfn-verdicts.ts, #8006)
      throw new ProvisioningError(
        `Lambda URL ${logicalId} declares no AuthType, which AWS::Lambda::Url requires; ` +
          `CloudFormation refuses the same template. Nothing was created; declare ` +
          `AuthType (AWS_IAM or NONE) in the template`,
        resourceType,
        logicalId
      );
    }
    const authType = requireConfigString(
      properties['AuthType'],
      'NONE',
      'AWS::Lambda::Url AuthType',
      replayWarn(log, context)
    ) as FunctionUrlAuthType;
    return { log, targetFunctionArn, authType };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { log, targetFunctionArn, authType } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    log.debug(`Creating Lambda URL ${logicalId}`);
    if (context?.replayingState === true && properties['AuthType'] === undefined) {
      log.warn(
        `Lambda URL ${logicalId} is being restored from a cdkd state record that ` +
          `carries no AuthType, so cdkd cannot vouch for the auth type the URL had. ` +
          `Creating it with the default (NONE), which makes the function URL PUBLIC. ` +
          `Verify the URL's auth type after the rollback completes and set ` +
          `'authType' explicitly in your CDK code if it should be AWS_IAM.`
      );
    }

    try {
      const cors = properties['Cors'] as Record<string, unknown> | undefined;

      const createParams: import('@aws-sdk/client-lambda').CreateFunctionUrlConfigCommandInput = {
        FunctionName: targetFunctionArn,
        AuthType: authType,
      };
      if (properties['Qualifier']) createParams.Qualifier = properties['Qualifier'] as string;
      if (properties['InvokeMode'])
        createParams.InvokeMode = properties['InvokeMode'] as InvokeMode;
      if (cors) {
        createParams.Cors = this.buildCorsConfig(cors);
      }

      const createClient = await this.createClient.get();
      const response = await createClient.send(new CreateFunctionUrlConfigCommand(createParams));

      const functionUrl = response.FunctionUrl;
      const functionArn = response.FunctionArn;

      log.debug(`Successfully created Lambda URL ${logicalId}: ${functionUrl}`);

      return {
        physicalId: functionArn || targetFunctionArn,
        attributes: {
          FunctionUrl: functionUrl,
          FunctionArn: functionArn,
        },
        copyIdentity: urlCreationIdentity(response.CreationTime),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Lambda URL ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            targetFunctionArn,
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
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['TargetFunctionArn'], physicalId],
      [previousProperties['TargetFunctionArn'], physicalId],
      [properties['TargetFunctionArn'], lambdaFunctionNameForMask(physicalId)],
      [previousProperties['TargetFunctionArn'], lambdaFunctionNameForMask(physicalId)],
      [
        properties['TargetFunctionArn'],
        typeof properties['TargetFunctionArn'] === 'string'
          ? properties['TargetFunctionArn']
          : undefined,
      ],
    ]);
    log.debug(`Updating Lambda URL ${logicalId}: ${physicalId}`);

    const handled = this.handledProperties.get('AWS::Lambda::Url') ?? new Set<string>();
    let changed = false;
    for (const key of handled) {
      if (
        JSON.stringify(properties[key] ?? null) !== JSON.stringify(previousProperties[key] ?? null)
      ) {
        changed = true;
        break;
      }
    }
    // No `attributes` key: an empty map would replace the recorded FunctionUrl / FunctionArn.
    if (!changed) {
      return { physicalId, wasReplaced: false };
    }

    // A state-borne unusable AuthType falls back to the previous value or is omitted, never 'NONE'
    // (that makes the URL public).
    let authTypeUnusable = false;
    const stateBorneDesired =
      context?.replayingState === true || context?.desiredFromAwsReadback === true;
    if (properties['AuthType'] === undefined) {
      if (!stateBorneDesired) {
        // cfn-verdict: lambda-url-auth-type (dated in scripts/cfn-verdicts.ts, #8006)
        throw new ProvisioningError(
          `Lambda URL ${logicalId} declares no AuthType, which AWS::Lambda::Url requires; ` +
            `CloudFormation refuses the same template. Nothing was applied; declare ` +
            `AuthType (AWS_IAM or NONE) in the template`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      authTypeUnusable = true;
      log.warn(
        `Lambda URL ${logicalId} is being reverted to a cdkd record that carries no ` +
          `AuthType. The function URL's existing auth type is kept for this update ` +
          `rather than reset to the default (NONE), which would make the URL public.`
      );
    }
    let requestedAuthType: FunctionUrlAuthType;
    try {
      requestedAuthType = requireConfigString(
        properties['AuthType'],
        'NONE',
        'AWS::Lambda::Url AuthType',
        stateBorneDesired
          ? {
              onUnusable: (message) => {
                authTypeUnusable = true;
                log.warn(
                  `${message} The function URL's existing auth type is kept for this ` +
                    `update rather than reset to the default (NONE), which would make ` +
                    `the URL public.`
                );
              },
            }
          : {}
      ) as FunctionUrlAuthType;
    } catch (error) {
      throw new ProvisioningError(
        `${log.mask(describeAwsFailure(error).detail)}. Nothing was applied to ` +
          `Lambda URL ${logicalId}; fix the template value`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
    const previousAuthType = previousProperties['AuthType'];
    const authType = authTypeUnusable
      ? typeof previousAuthType === 'string' && previousAuthType.trim() !== ''
        ? (previousAuthType as FunctionUrlAuthType)
        : undefined
      : requestedAuthType;

    // Record what was sent (previous AuthType, or no key), never 'NONE'. Add no
    // canonicalizeDesiredProperties twin: this is a substitution, not a narrowing.
    let effectiveProperties: Record<string, unknown> | undefined;
    if (authTypeUnusable) {
      effectiveProperties = { ...properties };
      if (authType === undefined) delete effectiveProperties['AuthType'];
      else effectiveProperties['AuthType'] = authType;
    }

    const updateParams: import('@aws-sdk/client-lambda').UpdateFunctionUrlConfigCommandInput = {
      FunctionName: physicalId,
      ...(authType !== undefined && { AuthType: authType }),
    };
    // UpdateFunctionUrlConfig merges. As in CloudFormation, a removed InvokeMode keeps its live
    // value.
    const invokeMode = properties['InvokeMode'] as InvokeMode | undefined;
    if (invokeMode !== undefined) updateParams.InvokeMode = invokeMode;
    // CloudFormation resets a removed Cors (`{}` clears it). Treat the all-empty readback
    // placeholder as no CORS on both sides.
    const newCorsRaw = properties['Cors'] as Record<string, unknown> | undefined;
    const prevCorsRaw = previousProperties['Cors'] as Record<string, unknown> | undefined;
    const newCorsBuilt = newCorsRaw ? this.buildCorsConfig(newCorsRaw) : undefined;
    const prevCorsBuilt = prevCorsRaw ? this.buildCorsConfig(prevCorsRaw) : undefined;
    const corsParam = clearOnUpdateRemoval(
      newCorsBuilt && Object.keys(newCorsBuilt).length > 0 ? newCorsBuilt : undefined,
      prevCorsBuilt && Object.keys(prevCorsBuilt).length > 0 ? prevCorsBuilt : undefined,
      {}
    );
    if (corsParam !== undefined) updateParams.Cors = corsParam;

    try {
      const response = await this.lambdaClient.send(
        new UpdateFunctionUrlConfigCommand(updateParams)
      );

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          FunctionUrl: response.FunctionUrl,
          FunctionArn: response.FunctionArn,
        },
        ...(effectiveProperties && { effectiveProperties }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Lambda URL ${logicalId}: ${text}`,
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
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const log = this.operationSinks(context?.maskSecrets, [
      [properties?.['TargetFunctionArn'], physicalId],
      [properties?.['TargetFunctionArn'], lambdaFunctionNameForMask(physicalId)],
    ]);
    log.debug(`Deleting Lambda URL ${logicalId}: ${physicalId}`);

    try {
      await this.lambdaClient.send(
        new DeleteFunctionUrlConfigCommand({ FunctionName: physicalId })
      );
      log.debug(`Successfully deleted Lambda URL ${logicalId}`);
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
        log.debug(`Lambda URL ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Lambda URL ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    try {
      const resp = await this.lambdaClient.send(
        new GetFunctionUrlConfigCommand({ FunctionName: physicalId })
      );
      switch (attributeName) {
        case 'FunctionArn':
          return resp.FunctionArn;
        case 'FunctionUrl':
          return resp.FunctionUrl;
        default:
          return undefined;
      }
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return undefined;
      throw err;
    }
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return LAMBDA_URL_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let resp;
    try {
      resp = await this.lambdaClient.send(
        new GetFunctionUrlConfigCommand({ FunctionName: physicalId })
      );
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    const result: Record<string, unknown> = {
      TargetFunctionArn: physicalId,
    };

    if (resp.AuthType !== undefined) result['AuthType'] = resp.AuthType;
    if (resp.InvokeMode !== undefined) result['InvokeMode'] = resp.InvokeMode;
    // Always emit Cors, so CORS added out of band shows as drift.
    const cors: Record<string, unknown> = {
      AllowOrigins: resp.Cors?.AllowOrigins ? [...resp.Cors.AllowOrigins] : [],
      AllowMethods: resp.Cors?.AllowMethods ? [...resp.Cors.AllowMethods] : [],
      AllowHeaders: resp.Cors?.AllowHeaders ? [...resp.Cors.AllowHeaders] : [],
      ExposeHeaders: resp.Cors?.ExposeHeaders ? [...resp.Cors.ExposeHeaders] : [],
    };
    if (resp.Cors?.MaxAge !== undefined) cors['MaxAge'] = resp.Cors.MaxAge;
    if (resp.Cors?.AllowCredentials !== undefined) {
      cors['AllowCredentials'] = resp.Cors.AllowCredentials;
    }
    result['Cors'] = cors;

    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    let resp;
    try {
      resp = await this.lambdaClient.send(
        new GetFunctionUrlConfigCommand({ FunctionName: input.knownPhysicalId })
      );
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
    return {
      physicalId: input.knownPhysicalId,
      attributes: definedAttributes({
        FunctionUrl: resp.FunctionUrl,
        FunctionArn: resp.FunctionArn,
      }),
    };
  }

  private buildCorsConfig(cors: Record<string, unknown>): import('@aws-sdk/client-lambda').Cors {
    const config: import('@aws-sdk/client-lambda').Cors = {};
    const allowOrigins = cors['AllowOrigins'];
    if (Array.isArray(allowOrigins) && allowOrigins.length > 0) {
      config.AllowOrigins = allowOrigins as string[];
    }
    const allowMethods = cors['AllowMethods'];
    if (Array.isArray(allowMethods) && allowMethods.length > 0) {
      config.AllowMethods = allowMethods as string[];
    }
    const allowHeaders = cors['AllowHeaders'];
    if (Array.isArray(allowHeaders) && allowHeaders.length > 0) {
      config.AllowHeaders = allowHeaders as string[];
    }
    const exposeHeaders = cors['ExposeHeaders'];
    if (Array.isArray(exposeHeaders) && exposeHeaders.length > 0) {
      config.ExposeHeaders = exposeHeaders as string[];
    }
    if (cors['MaxAge'] !== undefined) config.MaxAge = cors['MaxAge'] as number;
    if (cors['AllowCredentials'] !== undefined)
      config.AllowCredentials = cors['AllowCredentials'] as boolean;
    return config;
  }

  /**
   * Read only the returned ARN form: a name-form id can omit the `Qualifier` the URL was created
   * on.
   */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::Url') return undefined;
    const fnArn = /^function:[A-Za-z0-9_-]+(?::[A-Za-z0-9$_-]+)?$/;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, fnArn)) return undefined;
    const probe = async (): Promise<boolean> => {
      await this.lambdaClient.send(new GetFunctionUrlConfigCommand({ FunctionName: physicalId }));
      return false;
    };
    return readAbsenceInRegion(
      this.lambdaClient,
      context.expectedRegion,
      probe,
      isResourceNotFound
    );
  }

  recreatedCopyIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string; signal?: AbortSignal }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::Lambda::Url') return Promise.resolve(undefined);
    const fnArn = /^function:[A-Za-z0-9_-]+(?::[A-Za-z0-9$_-]+)?$/;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, fnArn)) {
      return Promise.resolve(undefined);
    }
    const client = this.lambdaClient;
    return readCopyIdentityInRegion(
      client,
      context,
      async (options) => {
        const resp = await client.send(
          new GetFunctionUrlConfigCommand({ FunctionName: physicalId }),
          options
        );
        return urlCreationIdentity(resp.CreationTime);
      },
      isResourceNotFound
    );
  }
}

function urlCreationIdentity(creationTime: string | undefined): string | undefined {
  return creationTime === undefined ? undefined : identityTimestamp(new Date(creationTime));
}
