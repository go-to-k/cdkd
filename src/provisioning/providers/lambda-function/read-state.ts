import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import {
  GetFunctionCommand,
  GetFunctionConfigurationCommand,
  GetFunctionConcurrencyCommand,
  GetFunctionRecursionConfigCommand,
  GetFunctionCodeSigningConfigCommand,
  GetRuntimeManagementConfigCommand,
  GetFunctionScalingConfigCommand,
  ResourceNotFoundException,
  CodeSigningConfigNotFoundException,
  type EnvironmentResponse,
} from '@aws-sdk/client-lambda';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { LATEST_PUBLISHED, SEPARATELY_APPLIED_KEYS } from './shared.js';
import { normalizeArchitectures } from './code-source.js';
import { noteUnreadKeys } from '../../unread-keys.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';

const UNSET_VPC_CONFIG = Object.freeze({
  SubnetIds: [],
  SecurityGroupIds: [],
  Ipv6AllowedForDualStack: false,
});

/** `Error` set means GetFunction could not return the variables: never spelled as "none". */
export function environmentRead(
  environment: EnvironmentResponse | undefined
): Record<string, unknown> {
  const variables = { ...environment?.Variables };
  if (environment?.Error === undefined) return { Variables: variables };
  return { Variables: variables, Error: { ErrorCode: environment.Error.ErrorCode ?? '' } };
}

/**
 * What `readCurrentState` spells for each top-level key once a removal applied: the value the
 * removal sends, as the read reports it.
 */
export function unsetReadSpellings(
  removalDefaults: ReadonlyMap<string, unknown> | undefined,
  read: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  if (removalDefaults === undefined) return {};
  const out: Record<string, unknown> = Object.fromEntries(removalDefaults);
  out['VpcConfig'] = UNSET_VPC_CONFIG;
  out['Architectures'] = normalizeArchitectures(undefined);
  out['RuntimeManagementConfig'] = { UpdateRuntimeOn: 'Auto' };
  // AWS reports the default log group beside the format.
  const name = read?.['FunctionName'];
  if (typeof name === 'string' && Object.hasOwn(out, 'LoggingConfig')) {
    out['LoggingConfig'] = { ...(out['LoggingConfig'] as object), LogGroup: `/aws/lambda/${name}` };
  } else delete out['LoggingConfig'];
  return out;
}

/**
 * Only ResourceNotFoundException means "not set"; other failures must throw, or drift reads the
 * missing key as a removal.
 */
function settingAbsent(error: unknown): boolean {
  return error instanceof ResourceNotFoundException;
}

export async function readUnsettled(
  this: LambdaFunctionProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType);
  if (typeof live !== 'object' || live === null) return live;
  const out: Record<string, unknown> = { ...live };
  const strict = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return undefined;
      throw error;
    }
  };
  const set = (key: string, value: unknown): void => {
    if (value === undefined) delete out[key];
    else out[key] = value;
  };
  if (names.has('ReservedConcurrentExecutions')) {
    const r = await strict(() =>
      this.lambdaClient.send(new GetFunctionConcurrencyCommand({ FunctionName: physicalId }))
    );
    set('ReservedConcurrentExecutions', r?.ReservedConcurrentExecutions);
  }
  if (names.has('RecursiveLoop')) {
    const r = await strict(() =>
      this.lambdaClient.send(new GetFunctionRecursionConfigCommand({ FunctionName: physicalId }))
    );
    set('RecursiveLoop', r?.RecursiveLoop);
  }
  if (names.has('RuntimeManagementConfig')) {
    const r = await strict(() =>
      this.lambdaClient.send(new GetRuntimeManagementConfigCommand({ FunctionName: physicalId }))
    );
    set(
      'RuntimeManagementConfig',
      r?.UpdateRuntimeOn === undefined
        ? undefined
        : {
            UpdateRuntimeOn: r.UpdateRuntimeOn,
            ...(r.RuntimeVersionArn !== undefined && { RuntimeVersionArn: r.RuntimeVersionArn }),
          }
    );
  }
  if (names.has('CodeSigningConfigArn')) {
    const r = await strict(() =>
      this.lambdaClient.send(new GetFunctionCodeSigningConfigCommand({ FunctionName: physicalId }))
    );
    set('CodeSigningConfigArn', r?.CodeSigningConfigArn);
  }
  if (names.has('FunctionScalingConfig')) {
    const r = await strict(() =>
      this.lambdaClient.send(
        new GetFunctionScalingConfigCommand({
          FunctionName: physicalId,
          Qualifier: LATEST_PUBLISHED,
        })
      )
    );
    set(
      'FunctionScalingConfig',
      r?.RequestedFunctionScalingConfig ?? r?.AppliedFunctionScalingConfig
    );
  }
  return out;
}

export async function createPendingStatus(
  this: LambdaFunctionProvider,
  physicalId: string
): Promise<string | undefined> {
  const { Configuration: latest } = await this.lambdaClient.send(
    new GetFunctionCommand({ FunctionName: physicalId })
  );
  const unready = (state: string | undefined): boolean =>
    state === 'Pending' || state === 'Deactivating' || state === 'Failed';
  if (unready(latest?.State)) return latest?.State;
  if (latest?.CapacityProviderConfig === undefined) return undefined;
  // A Managed Instances function runs its published version, which create() also waits for.
  const published = await this.lambdaClient.send(
    new GetFunctionConfigurationCommand({ FunctionName: physicalId, Qualifier: LATEST_PUBLISHED })
  );
  if (unready(published.State)) return `${LATEST_PUBLISHED} ${published.State}`;
  return published.LastUpdateStatus === 'InProgress' || published.LastUpdateStatus === 'Failed'
    ? `${LATEST_PUBLISHED} update ${published.LastUpdateStatus}`
    : undefined;
}

/**
 * Tags, concurrency, recursion, code signing and runtime management do not follow
 * State/LastUpdateStatus.
 */
export async function unsettledInTransition(
  this: LambdaFunctionProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  try {
    const resp = await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: physicalId }));
    const cfg = resp.Configuration;
    if (cfg?.State !== 'Pending' && cfg?.LastUpdateStatus !== 'InProgress') return new Set();
    return new Set([...names].filter((name) => !SEPARATELY_APPLIED_KEYS.has(name)));
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

export async function readCurrentState(
  this: LambdaFunctionProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  _properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const resp = await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: physicalId }));
    const cfg = resp.Configuration;
    if (!cfg) return undefined;

    const result: Record<string, unknown> = {};

    if (cfg.FunctionName !== undefined) result['FunctionName'] = cfg.FunctionName;
    if (cfg.Runtime !== undefined) result['Runtime'] = cfg.Runtime;
    if (cfg.Handler !== undefined) result['Handler'] = cfg.Handler;
    if (cfg.Role !== undefined) result['Role'] = cfg.Role;
    if (cfg.Timeout !== undefined) result['Timeout'] = cfg.Timeout;
    if (cfg.MemorySize !== undefined) result['MemorySize'] = cfg.MemorySize;
    result['Description'] = cfg.Description ?? '';
    result['Environment'] = environmentRead(cfg.Environment);
    if (cfg.Environment?.Error !== undefined) noteUnreadKeys(context, ['Environment']);
    result['Layers'] = (cfg.Layers ?? []).map((l) => l.Arn).filter((arn): arn is string => !!arn);
    result['Architectures'] = cfg.Architectures ? [...cfg.Architectures] : [];
    if (cfg.PackageType !== undefined) result['PackageType'] = cfg.PackageType;
    // Code.Location is a presigned URL, not the asset key; emit Code only when ImageUri or
    // SourceKMSKeyArn is present.
    const code: Record<string, unknown> = {};
    if (resp.Code?.ImageUri !== undefined) code['ImageUri'] = resp.Code.ImageUri;
    if (resp.Code?.SourceKMSKeyArn !== undefined) {
      code['SourceKMSKeyArn'] = resp.Code.SourceKMSKeyArn;
    }
    if (Object.keys(code).length > 0) result['Code'] = code;
    result['TracingConfig'] = { Mode: cfg.TracingConfig?.Mode ?? 'PassThrough' };
    if (cfg.EphemeralStorage?.Size !== undefined) {
      result['EphemeralStorage'] = { Size: cfg.EphemeralStorage.Size };
    }
    // Ipv6AllowedForDualStack comes back undefined or false for the same function, so default it
    // to false.
    result['VpcConfig'] = {
      SubnetIds: cfg.VpcConfig?.SubnetIds ? [...cfg.VpcConfig.SubnetIds] : [],
      SecurityGroupIds: cfg.VpcConfig?.SecurityGroupIds ? [...cfg.VpcConfig.SecurityGroupIds] : [],
      Ipv6AllowedForDualStack:
        cfg.VpcConfig?.Ipv6AllowedForDualStack ?? UNSET_VPC_CONFIG.Ipv6AllowedForDualStack,
    };

    // Emit these only when AWS reports them; a test pins the minimum-response key set.
    if (cfg.DeadLetterConfig?.TargetArn !== undefined) {
      result['DeadLetterConfig'] = { TargetArn: cfg.DeadLetterConfig.TargetArn };
    }
    if (cfg.KMSKeyArn !== undefined) {
      result['KmsKeyArn'] = cfg.KMSKeyArn;
    }
    if (cfg.FileSystemConfigs !== undefined && cfg.FileSystemConfigs.length > 0) {
      result['FileSystemConfigs'] = cfg.FileSystemConfigs.map((f) => ({
        Arn: f.Arn,
        LocalMountPath: f.LocalMountPath,
        ...(f.S3FilesConfig?.DirectS3Read !== undefined && {
          S3FilesConfig: { DirectS3Read: f.S3FilesConfig.DirectS3Read },
        }),
      }));
    }
    const imageConfig = cfg.ImageConfigResponse?.ImageConfig;
    if (imageConfig !== undefined) {
      const ic: Record<string, unknown> = {};
      if (imageConfig.EntryPoint !== undefined) ic['EntryPoint'] = [...imageConfig.EntryPoint];
      if (imageConfig.Command !== undefined) ic['Command'] = [...imageConfig.Command];
      if (imageConfig.WorkingDirectory !== undefined)
        ic['WorkingDirectory'] = imageConfig.WorkingDirectory;
      if (Object.keys(ic).length > 0) result['ImageConfig'] = ic;
    }
    if (cfg.SnapStart?.ApplyOn !== undefined) {
      result['SnapStart'] = { ApplyOn: cfg.SnapStart.ApplyOn };
    }
    if (cfg.LoggingConfig?.LogFormat !== undefined) {
      const lc: Record<string, unknown> = { LogFormat: cfg.LoggingConfig.LogFormat };
      if (cfg.LoggingConfig.ApplicationLogLevel !== undefined)
        lc['ApplicationLogLevel'] = cfg.LoggingConfig.ApplicationLogLevel;
      if (cfg.LoggingConfig.SystemLogLevel !== undefined)
        lc['SystemLogLevel'] = cfg.LoggingConfig.SystemLogLevel;
      if (cfg.LoggingConfig.LogGroup !== undefined) lc['LogGroup'] = cfg.LoggingConfig.LogGroup;
      result['LoggingConfig'] = lc;
    }

    if (cfg.DurableConfig !== undefined) {
      const dc: Record<string, unknown> = {};
      if (cfg.DurableConfig.ExecutionTimeout !== undefined)
        dc['ExecutionTimeout'] = cfg.DurableConfig.ExecutionTimeout;
      if (cfg.DurableConfig.RetentionPeriodInDays !== undefined)
        dc['RetentionPeriodInDays'] = cfg.DurableConfig.RetentionPeriodInDays;
      if (cfg.DurableConfig.KMSKeyArn !== undefined) dc['KMSKeyArn'] = cfg.DurableConfig.KMSKeyArn;
      if (Object.keys(dc).length > 0) result['DurableConfig'] = dc;
    }
    if (cfg.TenancyConfig?.TenantIsolationMode !== undefined) {
      result['TenancyConfig'] = { TenantIsolationMode: cfg.TenancyConfig.TenantIsolationMode };
    }
    if (cfg.RuntimeConfig !== undefined) {
      const rc: Record<string, unknown> = {};
      if (cfg.RuntimeConfig.RuntimeArn !== undefined)
        rc['RuntimeArn'] = cfg.RuntimeConfig.RuntimeArn;
      if (cfg.RuntimeConfig.RuntimeAlias !== undefined)
        rc['RuntimeAlias'] = cfg.RuntimeConfig.RuntimeAlias;
      if (Object.keys(rc).length > 0) result['RuntimeConfig'] = rc;
    }
    if (cfg.AcceleratorConfig?.AcceleratorMemorySize !== undefined) {
      result['AcceleratorConfig'] = {
        AcceleratorMemorySize: cfg.AcceleratorConfig.AcceleratorMemorySize,
      };
    }

    // GetFunctionScalingConfig reports the requested scaling settings until they are applied, then
    // only the applied ones.
    if (cfg.CapacityProviderConfig !== undefined) {
      result['CapacityProviderConfig'] = cfg.CapacityProviderConfig;
      try {
        const scaling = await this.lambdaClient.send(
          new GetFunctionScalingConfigCommand({
            FunctionName: physicalId,
            Qualifier: LATEST_PUBLISHED,
          })
        );
        const live = scaling.RequestedFunctionScalingConfig ?? scaling.AppliedFunctionScalingConfig;
        if (live !== undefined) result['FunctionScalingConfig'] = live;
      } catch (scalingErr) {
        if (!settingAbsent(scalingErr)) throw scalingErr;
      }
    }

    const tags = normalizeAwsTagsToCfn(resp.Tags);
    result['Tags'] = tags;

    try {
      const rlResp = await this.lambdaClient.send(
        new GetFunctionRecursionConfigCommand({ FunctionName: physicalId })
      );
      if (rlResp.RecursiveLoop !== undefined) {
        result['RecursiveLoop'] = rlResp.RecursiveLoop;
      }
    } catch (rlErr) {
      if (!settingAbsent(rlErr)) throw rlErr;
    }

    try {
      const pcResp = await this.lambdaClient.send(
        new GetFunctionConcurrencyCommand({ FunctionName: physicalId })
      );
      if (pcResp.ReservedConcurrentExecutions !== undefined) {
        result['ReservedConcurrentExecutions'] = pcResp.ReservedConcurrentExecutions;
      }
    } catch (pcErr) {
      if (!settingAbsent(pcErr)) throw pcErr;
    }

    // AWS rejects runtime-management and code-signing reads on Image functions
    // (InvalidParameterValueException).
    if (cfg.PackageType !== 'Image') {
      try {
        const rmResp = await this.lambdaClient.send(
          new GetRuntimeManagementConfigCommand({ FunctionName: physicalId })
        );
        if (rmResp.UpdateRuntimeOn !== undefined) {
          const rm: Record<string, unknown> = { UpdateRuntimeOn: rmResp.UpdateRuntimeOn };
          if (rmResp.RuntimeVersionArn !== undefined) {
            rm['RuntimeVersionArn'] = rmResp.RuntimeVersionArn;
          }
          result['RuntimeManagementConfig'] = rm;
        }
      } catch (rmErr) {
        if (!settingAbsent(rmErr)) throw rmErr;
      }

      try {
        const csResp = await this.lambdaClient.send(
          new GetFunctionCodeSigningConfigCommand({ FunctionName: physicalId })
        );
        if (csResp.CodeSigningConfigArn !== undefined) {
          result['CodeSigningConfigArn'] = csResp.CodeSigningConfigArn;
        }
      } catch (csErr) {
        if (!settingAbsent(csErr) && !(csErr instanceof CodeSigningConfigNotFoundException)) {
          throw csErr;
        }
      }
    }

    return result;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}
