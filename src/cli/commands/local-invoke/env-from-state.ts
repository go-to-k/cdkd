/**
 * The function's declared env for `cdkd local invoke`, against a state source
 * (`--from-state` / `--from-cfn-stack`): substitution, the deployed-env
 * readback (go-to-k/cdkd#8377), dynamic references, and the deployed role a
 * bare `--assume-role` reads (go-to-k/cdkd#8382). Split out of `command.ts`.
 */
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

/** The container env {@link resolveInvokeTemplateEnv} built from the function's template. */
export interface InvokeTemplateEnvResult {
  /** The function's resolved declared env vars (before the `AWS_LAMBDA_*` and credential keys). */
  env: Record<string, string>;
  /**
   * Keys whose VALUE must stay off the `docker run` argv (a value-less
   * `-e KEY`): a decrypted SecureString, a value resolved at the cross-stack
   * boundary, a cross-stack value holding a producer stack's secret (or one
   * cdkd could not check), and a resolved CloudFormation dynamic reference.
   */
  sensitiveEnvKeys: Set<string>;
  /**
   * The loaded state, when a state-source flag loaded one (the `--assume-role`
   * hint path), with the record's mixed-mode provenance (go-to-k/cdkd#8382).
   */
  stateForRoleHint?: StackState & StateRecordProvenance;
  /**
   * Bare `--assume-role` under `--from-cfn-stack`: the deployed function's
   * role (`GetFunctionConfiguration.Role`), read only when the record carries
   * none, as cdk-local's `local invoke` does (go-to-k/cdkd#8382).
   */
  deployedRoleArn?: string;
  /**
   * The loaded state record's region: where the stack was deployed. A fallback
   * for the container's `AWS_REGION` (go-to-k/cdkd#6200).
   */
  stateRegion?: string;
}

/**
 * Build the function's declared env for `cdkd local invoke`.
 *
 * PR 2 — `--from-state`: load cdkd's S3 state for the target stack and
 * pre-substitute intrinsic-valued env vars before they hit the regular
 * env-resolver. State load failures are surfaced as warnings (we keep PR 1
 * behavior — drop intrinsic vars and continue) rather than hard errors, so a
 * missing / corrupt state file doesn't abort an invoke that the user wanted to
 * run with `--env-vars` overrides anyway.
 *
 * PR #294 follow-up (issue #293): when `--from-state` is set AND the
 * function's template env contains any intrinsic value, build a
 * `SubstitutionContext` carrying both the deployed `resources` map AND a
 * `pseudoParameters` bag so `Fn::Join` / `Fn::Sub` bodies that splice
 * `${AWS::AccountId}` / `${AWS::Region}` / `${AWS::Partition}` /
 * `${AWS::URLSuffix}` resolve cleanly. The pseudo bag is sourced from the
 * resolved region (`--region` > AWS_REGION > AWS_DEFAULT_REGION >
 * synth-derived stack region) + a single `sts:GetCallerIdentity` call.
 * Mirrors the ECS run-task implementation so both `cdkd local * --from-state`
 * paths share semantics.
 *
 * Issue #2056 / go-to-k/cdk-local#784: CloudFormation dynamic references
 * (`{{resolve:...}}`) are resolved locally, with the developer's credentials
 * (`--profile` honoured), before the container starts — a same-stack env value
 * carrying one, and a cross-stack value whose producer output cdkd persisted
 * REDACTED back to its token (#1899). A lookup that fails throws, naming the
 * reference and the IAM permission, so the container never starts with the
 * token in place of the value. This mirrors cdk-local's
 * `resolveLambdaContainerEnv`, which cdkd's invoke does not use, with the same
 * `cdk-local/internal` helpers; keep the two in step.
 */
export async function resolveInvokeTemplateEnv(
  lambda: ResolvedLambda,
  options: LocalInvokeOptions
): Promise<InvokeTemplateEnvResult> {
  // One resolver per invoke, shared by the cross-stack boundary and the final
  // env pass, so each (reference, region) is fetched once.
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
  // Keys filled from the deployed function's env: already plaintext.
  const deployedFilledKeys = new Set<string>();
  let stateForRoleHint: (StackState & StateRecordProvenance) | undefined;
  let deployedRoleArn: string | undefined;
  // Region of the stack that owns the env: the loaded state record's.
  let ownerRegion: string | undefined;
  const declaredEnv = getTemplateEnv(lambda.resource);
  const overrides = readEnvOverridesFile(options.envVars);
  const lambdaCdkPath = readCdkPathOrUndefined(lambda.resource);
  // Keys an `--env-vars` override replaces never reach state substitution, so
  // an override also skips a cross-stack dynamic-reference lookup — the remedy
  // the resolver's error message names.
  const overriddenKeys = keysOverriddenBy(
    declaredEnv,
    (env) => resolveEnvVars(lambda.logicalId, lambdaCdkPath, env, overrides).resolved
  );
  let templateEnv = declaredEnv && withoutKeys(declaredEnv, overriddenKeys);
  // Issue #606: pick the right LocalStateProvider for the supplied
  // flags. `--from-state` and `--from-cfn-stack` are mutually
  // exclusive — the helper throws when both are set. Returns
  // `undefined` when neither is set (skip the substitution pass
  // entirely; PR 1 warn-and-drop behavior is preserved).
  // AWS Emulator mixed mode: names, `{{resolve:...}}` and SSM parameters
  // follow THIS function's own "real-aws" exceptions (go-to-k/cdkd#6150).
  const workload = { logicalId: lambda.logicalId, cdkPath: lambdaCdkPath };
  const stateProvider = createLocalStateProvider(
    options,
    lambda.stack.stackName,
    // A profile-only region still reaches the CloudFormation read (and, under
    // `--aws-emulator`, the detection of the emulator copy), as on invoke-agentcore.
    await resolveCfnFallbackRegion(options, lambda.stack.region),
    { workload }
  );
  if (stateProvider) {
    try {
      const loaded = await stateProvider.load(lambda.stack.stackName, lambda.stack.region);
      if (loaded) {
        ownerRegion = loaded.region;
        // Synthetic StackState shape consumed by the legacy
        // `--assume-role` hint path. Sufficient for
        // `resolveExecutionRoleArnFromState`, which only touches
        // `state.resources[...].properties.Role` /
        // `attributes.Arn`. The CFn provider leaves both empty per
        // its v1 contract, so the auto-resolve fallback warns
        // exactly as it would for a partially-populated cdkd state.
        stateForRoleHint = {
          version: 1,
          stackName: lambda.stack.stackName,
          resources: loaded.resources,
          outputs: loaded.outputs,
          lastModified: 0,
          // Which records came from real AWS, in mixed mode (go-to-k/cdkd#8382).
          ...stateRecordProvenance(loaded),
        };
        // Bare `--assume-role`: a CloudFormation listing names the role but
        // carries no `Arn` attribute, so read the deployed function's own role
        // while the provider is alive. A `--from-cfn-stack` read, so it runs as
        // the caller (go-to-k/cdkd#8382).
        deployedRoleArn = await deployedExecutionRoleArn(
          options,
          stateProvider,
          stateForRoleHint,
          lambda.logicalId
        );
        const subContext: SubstitutionContext = {
          // An `Fn::GetAtt` the `--from-cfn-stack` record does not carry, read
          // back from the deployed resource BEFORE the deployed-env fallback
          // below (go-to-k/cdkd#8431). Only the env this function substitutes:
          // `--env-vars`-overridden keys are already out of `templateEnv`.
          resources: await readBackEnvAttributes(stateProvider, loaded.resources, templateEnv),
          consumerRegion: loaded.region,
          // A cross-stack value carrying a token is resolved at the boundary,
          // against the PRODUCER's region, which cdk-local passes in. The key
          // then lands in the audit's `sensitiveKeys`.
          resolveDynamicReferences: (value, producerRegion) =>
            dynamicRefs.resolveString(value, {
              region: producerRegion,
              consumer: `Lambda ${lambda.logicalId} cross-stack env value`,
              workload,
            }),
        };
        if (envHasIntrinsicValue(templateEnv)) {
          // An env-agnostic stack has no synth region; the state record's region is
          // where it was deployed, as `local start-api` uses (go-to-k/cdkd#6325).
          const pseudo = await resolvePseudoParametersForInvoke(
            lambda.stack.region ?? loaded.region,
            options
          );
          subContext.pseudoParameters = withDeployedStackName(
            pseudo,
            options,
            lambda.stack.stackName
          );
          // A `Ref` to an SSM-typed template parameter (go-to-k/cdkd#6307).
          Object.assign(
            subContext,
            await templateSsmParameters(stateProvider, lambda.stack.template)
          );
        }
        // Issue #454 — build the cross-stack resolver only when the env
        // actually references `Fn::ImportValue` / `Fn::GetStackOutput`.
        // The resolver opens an additional client; literal + same-stack-
        // intrinsic env maps shouldn't pay that cost.
        if (envHasCrossStackIntrinsic(templateEnv)) {
          const resolver = await stateProvider.buildCrossStackResolver(loaded.region);
          if (resolver) {
            subContext.crossStackResolver = resolver;
          }
        }
        // A producer stack's secret read through the cross-stack resolver joins
        // the audit's `sensitiveKeys` too (go-to-k/cdkd#6341).
        const { env, audit } = await substituteEnvVarsJudgedAsync(templateEnv, subContext);
        templateEnv = env;
        const label = stateProvider.label;
        for (const key of audit.resolvedKeys) {
          logger.debug(`${label}: substituted env var ${key}`);
        }
        // Keys static substitution could not resolve (an `Fn::GetAtt` the
        // `--from-cfn-stack` record does not carry) are read back from the
        // deployed function's own `Environment.Variables`, as cdk-local's
        // `local invoke` does (go-to-k/cdkd#8377). Every filled value stays off
        // the `docker run` argv: nothing proves a deployed value is not a secret.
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
        // A key the finch warning already named draws no second line.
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

  // Resolve env vars. Intrinsic-valued template entries (i.e. the ones
  // `--from-state` could not substitute, plus all of them when the flag
  // is off) are warned about and dropped; the user can override them via
  // --env-vars (SAM-shape).
  const envResult = resolveEnvVars(lambda.logicalId, lambdaCdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    // The state-resolver already warned for keys it tried + failed on, so
    // suppress the per-key duplicate warn here. The `--env-vars` /
    // wait-for-state hints still fire for the no-flag path, which is the
    // original PR 1 UX.
    if (stateAudit && stateAudit.unresolved.some((u) => u.key === key)) continue;
    // Prefer the L2 form (`MyStack/MyFn`) in the suggestion since that
    // matches docs/local-invoke.md's target-resolution guidance and the
    // `cdkd local invoke` target shape;
    // the resolver's prefix rule accepts either form.
    const overrideKeyExample = lambdaCdkPath?.replace(/\/Resource$/, '') ?? lambda.logicalId;
    logger.warn(
      `Environment variable ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}), or pass --from-state (cdkd-deployed) / --from-cfn-stack (cdk-deployed) to recover deployed values.`
    );
  }
  warnAwsEmulatorStateSourceHint(envResult.unresolved.length, stateProvider !== undefined);

  // Same-stack dynamic references, against the region of the stack that owns
  // the env. Left as they are: keys already holding plaintext (the audit's
  // `sensitiveKeys` — a decrypted SecureString, or a value resolved at the
  // cross-stack boundary; scanning plaintext could quote a fragment of it in
  // an error) and keys that did not come from the template unchanged
  // (`--env-vars` overrides), which CloudFormation never sees.
  // A value read back from the deployed function is what CloudFormation
  // resolved at deploy time, so it is plaintext too.
  const plaintextKeys = new Set<string>([
    ...(stateAudit?.sensitiveKeys ?? []),
    ...deployedFilledKeys,
  ]);
  for (const key of keysNotFromTemplate(templateEnv, envResult.resolved)) plaintextKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    // Mixed mode: routed by THIS function's own "real-aws" exceptions (go-to-k/cdkd#6150).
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

/**
 * The deployed function's execution role for a bare `--assume-role`, read
 * through the provider's `resolveLambdaExecutionRoleArn` only when the state
 * record names no ARN. Only the CFn provider implements the read.
 *
 * Never in AWS Emulator mixed mode: the role is assumed in REAL AWS, and the
 * provider may be the emulator's alone (cdk-local hands back the emulator
 * provider when only another workload has an exception), so the ARN it reads
 * may name an emulator role. Without a real-side provenance check no read is
 * made and the miss is warned about.
 */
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
  // Shape-checked: the provider is an interface a host may implement.
  if (!isIamRoleArn(arn)) {
    getLogger().warn(
      safeMsg`--assume-role: GetFunctionConfiguration for ${quotedOrDescribed(logicalId, 'logical id')} produced a value that is not a well-formed IAM role ARN: ` +
        safeMsg`${shellBoundedDisplay(displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}. Ignoring it.`
    );
    return undefined;
  }
  return arn;
}
