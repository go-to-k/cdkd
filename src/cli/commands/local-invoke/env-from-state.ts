import { getLogger } from '../../../utils/logger.js';
import { displayIdent, ROLE_ARN_MAX_CODE_POINTS, safeMsg } from '../../../utils/display-safe.js';
import { quotedOrDescribed, shellBoundedDisplay } from '../../../utils/pasteable-command.js';
import {
  mixedModeActive,
  stateRecordProvenance,
  type StateRecordProvenance,
  warnAwsEmulatorStateSourceHint,
} from '../../../local/local-aws-wiring.js';
import { isIamRoleArn } from '../../../utils/role-arn.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import {
  createLocalStateProvider,
  resolveCfnFallbackRegion,
  withDeployedStackName,
} from '../local-state-source.js';
import { type ResolvedLambda } from '../../../local/lambda-resolver.js';
import { resolveEnvVars } from '../../../local/env-resolver.js';
import {
  type StateEnvSubstitutionAudit,
  type SubstitutionContext,
} from '../../../local/state-resolver.js';
import { substituteEnvVarsJudgedAsync } from '../../../local/cross-stack-watch.js';
import type { StackState } from '../../../types/state.js';
import {
  type DynamicReferenceResolver,
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  resolveDynamicReferencesInEnv,
  withoutKeys,
} from 'cdk-local/internal';
import { createCallerDynamicReferenceResolver } from '../../../local/dynamic-reference.js';
import { templateSsmParameters } from '../../../local/state-ssm-parameters.js';
import { fillFromDeployedFunctionEnv, physicalIdOfType } from '../../../local/deployed-env-fill.js';
import { readBackEnvAttributes } from '../../../local/state-attribute-readback.js';
import { classifyExecutionRoleArnFromState } from './execution-role.js';
import type { LocalStateProvider } from 'cdk-local';
import {
  envHasCrossStackIntrinsic,
  envHasIntrinsicValue,
  getTemplateEnv,
  readEnvOverridesFile,
  resolvePseudoParametersForInvoke,
} from './template-env.js';
import { type LocalInvokeOptions } from './types.js';

export interface InvokeTemplateEnvResult {
  env: Record<string, string>;
  /**
   * Values of these keys stay off the `docker run` argv (pass a value-less `-e KEY`); they may be
   * secrets.
   */
  sensitiveEnvKeys: Set<string>;
  stateForRoleHint?: StackState & StateRecordProvenance;
  deployedRoleArn?: string;
  stateRegion?: string;
}

/** Keep dynamic-reference resolution in step with cdk-local's `resolveLambdaContainerEnv`. */
export async function resolveInvokeTemplateEnv(
  lambda: ResolvedLambda,
  options: LocalInvokeOptions
): Promise<InvokeTemplateEnvResult> {
  const dynamicRefs = createCallerDynamicReferenceResolver(options.profile);
  try {
    return await resolveInvokeTemplateEnvWith(lambda, options, dynamicRefs);
  } finally {
    dynamicRefs.dispose();
  }
}

async function resolveInvokeTemplateEnvWith(
  lambda: ResolvedLambda,
  options: LocalInvokeOptions,
  dynamicRefs: DynamicReferenceResolver
): Promise<InvokeTemplateEnvResult> {
  const logger = getLogger();
  let stateAudit: StateEnvSubstitutionAudit | undefined;
  const deployedFilledKeys = new Set<string>();
  let stateForRoleHint: (StackState & StateRecordProvenance) | undefined;
  let deployedRoleArn: string | undefined;
  let ownerRegion: string | undefined;
  const declaredEnv = getTemplateEnv(lambda.resource);
  const overrides = readEnvOverridesFile(options.envVars);
  const lambdaCdkPath = readCdkPathOrUndefined(lambda.resource);
  // Exclude `--env-vars` keys before state substitution, so an override skips a failing
  // cross-stack reference lookup.
  const overriddenKeys = keysOverriddenBy(
    declaredEnv,
    (env) => resolveEnvVars(lambda.logicalId, lambdaCdkPath, env, overrides).resolved
  );
  let templateEnv = declaredEnv && withoutKeys(declaredEnv, overriddenKeys);
  const workload = { logicalId: lambda.logicalId, cdkPath: lambdaCdkPath };
  const stateProvider = createLocalStateProvider(
    options,
    lambda.stack.stackName,
    await resolveCfnFallbackRegion(options, lambda.stack.region),
    { workload }
  );
  if (stateProvider) {
    try {
      const loaded = await stateProvider.load(lambda.stack.stackName, lambda.stack.region);
      if (loaded) {
        ownerRegion = loaded.region;
        stateForRoleHint = {
          version: 1,
          stackName: lambda.stack.stackName,
          resources: loaded.resources,
          outputs: loaded.outputs,
          lastModified: 0,
          ...stateRecordProvenance(loaded),
        };
        deployedRoleArn = await deployedExecutionRoleArn(
          options,
          stateProvider,
          stateForRoleHint,
          lambda.logicalId
        );
        const subContext: SubstitutionContext = {
          // `Fn::GetAtt` read-back must run before the deployed-env fallback.
          resources: await readBackEnvAttributes(stateProvider, loaded.resources, templateEnv),
          consumerRegion: loaded.region,
          resolveDynamicReferences: (value, producerRegion) =>
            dynamicRefs.resolveString(value, {
              region: producerRegion,
              consumer: `Lambda ${lambda.logicalId} cross-stack env value`,
              workload,
            }),
        };
        if (envHasIntrinsicValue(templateEnv)) {
          const pseudo = await resolvePseudoParametersForInvoke(
            lambda.stack.region ?? loaded.region,
            options
          );
          subContext.pseudoParameters = withDeployedStackName(
            pseudo,
            options,
            lambda.stack.stackName
          );
          Object.assign(
            subContext,
            await templateSsmParameters(stateProvider, lambda.stack.template)
          );
        }
        if (envHasCrossStackIntrinsic(templateEnv)) {
          const resolver = await stateProvider.buildCrossStackResolver(loaded.region);
          if (resolver) {
            subContext.crossStackResolver = resolver;
          }
        }
        const { env, audit } = await substituteEnvVarsJudgedAsync(templateEnv, subContext);
        templateEnv = env;
        const label = stateProvider.label;
        for (const key of audit.resolvedKeys) {
          logger.debug(`${label}: substituted env var ${key}`);
        }
        // Deployed-env values stay off the `docker run` argv: any of them may be a secret.
        const fill = await fillFromDeployedFunctionEnv(
          stateProvider,
          physicalIdOfType(loaded.resources, lambda.logicalId, 'AWS::Lambda::Function'),
          templateEnv,
          audit.unresolved,
          label
        );
        templateEnv = fill.env;
        for (const key of fill.filled) deployedFilledKeys.add(key);
        stateAudit = {
          resolvedKeys: [...audit.resolvedKeys, ...fill.filled],
          unresolved: fill.stillUnresolved,
          sensitiveKeys: [...audit.sensitiveKeys, ...fill.filled],
        };
        const withheld = new Set(fill.withheld ?? []);
        for (const { key, reason } of stateAudit.unresolved) {
          if (withheld.has(key)) continue;
          logger.warn(
            `${label}: could not substitute env var ${key} (${reason}). ` +
              `Override it via --env-vars or it will be dropped.`
          );
        }
      }
    } finally {
      stateProvider.dispose();
    }
  }

  const envResult = resolveEnvVars(lambda.logicalId, lambdaCdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    if (stateAudit && stateAudit.unresolved.some((u) => u.key === key)) continue;
    const overrideKeyExample = lambdaCdkPath?.replace(/\/Resource$/, '') ?? lambda.logicalId;
    logger.warn(
      `Environment variable ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}), or pass --from-state (cdkd-deployed) / --from-cfn-stack (cdk-deployed) to recover deployed values.`
    );
  }
  warnAwsEmulatorStateSourceHint(envResult.unresolved.length, stateProvider !== undefined);

  // Never scan plaintext for references (errors could quote it); `--env-vars` values are never
  // resolved.
  const plaintextKeys = new Set<string>([
    ...(stateAudit?.sensitiveKeys ?? []),
    ...deployedFilledKeys,
  ]);
  for (const key of keysNotFromTemplate(templateEnv, envResult.resolved)) plaintextKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
    region: firstUsableRegion(
      ownerRegion,
      options.stackRegion,
      lambda.stack.region,
      options.region
    ),
    label: `Lambda ${lambda.logicalId}`,
    skipKeys: plaintextKeys,
    resolver: dynamicRefs,
  });

  return {
    env: dynamic.env,
    sensitiveEnvKeys: new Set([...(stateAudit?.sensitiveKeys ?? []), ...dynamic.resolvedKeys]),
    ...(stateForRoleHint !== undefined && { stateForRoleHint }),
    ...(deployedRoleArn !== undefined && { deployedRoleArn }),
    ...(ownerRegion !== undefined && { stateRegion: ownerRegion }),
  };
}

/** Never read the role in mixed mode: an emulator role ARN would be assumed against real STS. */
async function deployedExecutionRoleArn(
  options: LocalInvokeOptions,
  stateProvider: Pick<LocalStateProvider, 'resolveLambdaExecutionRoleArn'>,
  state: StackState & StateRecordProvenance,
  logicalId: string
): Promise<string | undefined> {
  if (options.assumeRole !== true || !stateProvider.resolveLambdaExecutionRoleArn) return undefined;
  if (mixedModeActive()) return undefined;
  if (classifyExecutionRoleArnFromState(state, logicalId).kind !== 'miss') return undefined;
  const physicalId = physicalIdOfType(state.resources, logicalId, 'AWS::Lambda::Function');
  if (!physicalId) return undefined;
  const arn = await stateProvider.resolveLambdaExecutionRoleArn(physicalId);
  if (arn === undefined) return undefined;
  if (!isIamRoleArn(arn)) {
    getLogger().warn(
      safeMsg`--assume-role: GetFunctionConfiguration for ${quotedOrDescribed(logicalId, 'logical id')} produced a value that is not a well-formed IAM role ARN: ` +
        safeMsg`${shellBoundedDisplay(displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}. Ignoring it.`
    );
    return undefined;
  }
  return arn;
}
