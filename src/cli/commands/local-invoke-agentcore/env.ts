import { getLogger } from '../../../utils/logger.js';
import {
  keepEmulatorIssuedCredentials,
  mixedModeActive,
  realAwsException,
  resolveContainerRegion,
  setContainerRegion,
  stateRoleRecordIsEmulatorSide,
  warnAwsEmulatorStateSourceHint,
} from '../../../local/local-aws-wiring.js';
import {
  MIXED_MODE_NO_DEPLOYED_ROLE_READ,
  mixedModeEmulatorRoleWarning,
} from '../local-invoke/execution-role.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import {
  displayIdent,
  displaySafe,
  ROLE_ARN_MAX_CODE_POINTS,
  safeMsg,
} from '../../../utils/display-safe.js';
import { quotedOrDescribed, shellBoundedDisplay } from '../../../utils/pasteable-command.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  assertSendableRoleArn,
  explicitRoleArnOrThrow,
  isIamRoleArn,
  sendableAssumeRoleCommand,
} from '../../../utils/role-arn.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { emulateRoleAfterDeniedAssume } from '../../../local/role-permission-emulation.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import type { LocalStateProvider, LocalStateRecord } from 'cdk-local';
import { getEmbedConfig } from 'cdk-local';
import {
  type DynamicReferenceResolver,
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  resolveDynamicReferencesInEnv,
  withoutKeys,
} from 'cdk-local/internal';
import { createCallerDynamicReferenceResolver } from '../../../local/dynamic-reference.js';
import { type ResolvedAgentCoreRuntime } from '../../../local/agentcore-resolver.js';
import { resolveEnvVars } from '../../../local/env-resolver.js';
import { readBackEnvAttributes } from '../../../local/state-attribute-readback.js';
import { type SubstitutionContext } from '../../../local/state-resolver.js';
import { substituteEnvVarsJudgedAsync } from '../../../local/cross-stack-watch.js';
import {
  derivePseudoParametersFromRegion,
  type ImageResolutionContext,
} from '../../../local/intrinsic-image.js';
import {
  applyProfileCredentialsOverlay,
  resolveExecutionRoleArnFromState,
} from '../local-invoke.js';
import { type ProfileCredentialsFile } from '../local-profile-credentials-file.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import {
  applyCallerIdentityCredentials,
  AWS_CREDENTIAL_ENV_KEYS,
} from '../../../utils/caller-credentials.js';
import { readEnvOverridesFile } from './event-input.js';
import { physicalIdOfType } from '../../../local/deployed-env-fill.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';
import { withDeployedStackName } from '../local-state-source.js';

/** Mirrors cdk-local's AgentCore `buildContainerEnv`; keep the two in step. */
export async function buildContainerEnv(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined
): Promise<{ env: Record<string, string>; sensitiveEnvKeys: Set<string> }> {
  // One resolver per container env, so each (reference, region) is fetched once.
  const dynamicRefs = createCallerDynamicReferenceResolver(options.profile);
  try {
    return await buildContainerEnvWith(
      resolved,
      options,
      profileCredentials,
      profileCredsFile,
      stateProvider,
      loaded,
      imageContext,
      dynamicRefs
    );
  } finally {
    dynamicRefs.dispose();
  }
}

async function buildContainerEnvWith(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined,
  dynamicRefs: DynamicReferenceResolver
): Promise<{ env: Record<string, string>; sensitiveEnvKeys: Set<string> }> {
  const logger = getLogger();
  const overrides = readEnvOverridesFile(options.envVars);
  const cdkPath = readCdkPathOrUndefined(resolved.resource);
  const workload = { logicalId: resolved.logicalId, cdkPath };
  // Keys an `--env-vars` override replaces must skip state substitution, so no cross-stack lookup
  // runs for them.
  const overriddenKeys = keysOverriddenBy(
    resolved.environmentVariables,
    (env) => resolveEnvVars(resolved.logicalId, cdkPath, env, overrides).resolved
  );
  let templateEnv: Record<string, unknown> = withoutKeys(
    resolved.environmentVariables,
    overriddenKeys
  );
  const sensitiveEnvKeys = new Set<string>();

  if (stateProvider && loaded) {
    const subContext: SubstitutionContext = {
      resources: await readBackEnvAttributes(
        stateProvider,
        imageContext?.stateResources ?? loaded.resources,
        templateEnv
      ),
      consumerRegion: loaded.region,
      // A cross-stack dynamic reference resolves against the PRODUCER's region.
      resolveDynamicReferences: (value, producerRegion) =>
        dynamicRefs.resolveString(value, {
          region: producerRegion,
          consumer: `AgentCore Runtime ${resolved.logicalId} cross-stack env value`,
          workload,
        }),
    };
    subContext.pseudoParameters =
      imageContext?.pseudoParameters ??
      withDeployedStackName(
        derivePseudoParametersFromRegion(loaded.region),
        options,
        resolved.stack.stackName
      );
    if (imageContext?.stateParameters) subContext.parameters = imageContext.stateParameters;
    if (imageContext?.stateSensitiveParameters?.length) {
      subContext.sensitiveParameters = new Set(imageContext.stateSensitiveParameters);
    }
    const resolver = await stateProvider.buildCrossStackResolver(loaded.region);
    if (resolver) subContext.crossStackResolver = resolver;
    const { env, audit } = await substituteEnvVarsJudgedAsync(templateEnv, subContext);
    templateEnv = env;
    for (const key of audit.resolvedKeys) {
      logger.debug(`${stateProvider.label}: substituted env var ${key}`);
    }
    // These keys can hold secrets: keep them off the `docker run` argv.
    for (const key of audit.sensitiveKeys) sensitiveEnvKeys.add(key);
    for (const { key, reason } of audit.unresolved) {
      logger.warn(
        `${stateProvider.label}: could not substitute env var ${key} (${reason}). ` +
          `Override it via --env-vars or it will be dropped.`
      );
    }
  }

  const envResult = resolveEnvVars(resolved.logicalId, cdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    const overrideKeyExample = cdkPath?.replace(/\/Resource$/, '') ?? resolved.logicalId;
    logger.warn(
      `Environment variable ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}), ` +
        `or pass a state-source flag (e.g. --from-cfn-stack) to recover deployed values.`
    );
  }
  warnAwsEmulatorStateSourceHint(envResult.unresolved.length, stateProvider !== undefined);

  const skipKeys = keysNotFromTemplate(templateEnv, envResult.resolved);
  for (const key of sensitiveEnvKeys) skipKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    workload,
    region: firstUsableRegion(
      loaded?.region,
      options.stackRegion,
      resolved.stack.region,
      options.region
    ),
    label: `AgentCore Runtime ${resolved.logicalId}`,
    skipKeys,
    resolver: dynamicRefs,
  });
  for (const key of dynamic.resolvedKeys) sensitiveEnvKeys.add(key);

  const dockerEnv: Record<string, string> = { ...dynamic.env };
  const assumeRoleArn = resolveAssumeRoleArn(options, resolved, loaded);
  await applyAgentCoreCredentialEnv(dockerEnv, {
    ...(assumeRoleArn !== undefined && { assumeRoleArn }),
    ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
    ...(options.region !== undefined && { region: options.region }),
    ...(resolved.stack.region !== undefined && { stackRegion: resolved.stack.region }),
    ...(loaded?.region !== undefined && { stateRegion: loaded.region }),
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(profileCredentials !== undefined && { profileCredentials }),
    ...(profileCredsFile !== undefined && {
      profileCredsFile: {
        containerPath: profileCredsFile.containerPath,
        profileName: profileCredsFile.profileName,
      },
    }),
  });
  return { env: dockerEnv, sensitiveEnvKeys };
}

export async function resolveStackAccountId(
  region: string | undefined,
  profile: string | undefined,
  fromState: boolean,
  fromCfnStack: string | boolean | undefined,
  realAwsSide?: boolean
): Promise<string | undefined> {
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  let sts: InstanceType<typeof STSClient>;
  if (!fromState && fromCfnStack !== undefined && fromCfnStack !== false) {
    // `--from-cfn-stack` reads as the CALLER, so `${AWS::AccountId}` must never come from the
    // `--role-arn` role.
    sts = new STSClient({
      ...awsClientDefaults({
        profile,
        ignoreAssumedRole: true,
        realAws: realAwsSide ?? realAwsException('STS'),
      }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  } else {
    // With `--from-state` or no state source, `${AWS::AccountId}` is the DEPLOY account
    // (`--role-arn` role); no credential reaches the agent.
    // cdkd-local-role-identity: `--from-state` read the state record as the `--role-arn` role
    // when one is published (go-to-k/cdkd#3230), and with no state source the stack is the one
    // deployed there, so `${AWS::AccountId}` is the DEPLOY account: asked through
    // `awsClientDefaults` as that role (go-to-k/cdkd#5001). Only the account ID is taken; no
    // credential reaches the emulated agent.
    sts = new STSClient({
      ...awsClientDefaults({ profile, realAws: realAwsSide ?? realAwsException('STS') }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  }
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    return identity.Account;
  } finally {
    sts.destroy();
  }
}

export async function applyAgentCoreCredentialEnv(
  dockerEnv: Record<string, string>,
  args: {
    assumeRoleArn?: string;
    emulateRoleVia?: string;
    region?: string;
    stackRegion?: string;
    stateRegion?: string;
    profile?: string;
    profileCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    profileCredsFile?: { containerPath: string; profileName: string };
  }
): Promise<void> {
  const logger = getLogger();
  let assumeSucceeded = false;
  // Region must be case-folded: SDK endpoint resolution is case-sensitive.
  const containerRegion = await resolveContainerRegion({
    region: args.region,
    stackRegion: args.stackRegion,
    stateRegion: args.stateRegion,
    profile: args.profile,
  });
  if (args.assumeRoleArn) {
    const stsRegion = containerRegion;
    try {
      const creds = await assumeAgentCoreExecutionRole(
        args.assumeRoleArn,
        stsRegion,
        args.emulateRoleVia
      );
      // cdkd-local-env-identity: `--assume-role`'s own STS hop — the flag whose
      // entire job is to choose the emulated agent's identity. Its STS client
      // opts out of the `--role-arn` role, so the hop is answered by the caller.
      dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
      dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
      setContainerRegion(dockerEnv, stsRegion);
      assumeSucceeded = true;
    } catch (err) {
      logger.warn(
        `--assume-role: STS AssumeRole(${displayIdent(args.assumeRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) failed: ${describeLocalAwsFailureForWarn(err, 'STS AssumeRole')}. ` +
          "Falling back to the developer's shell credentials."
      );
    }
  }
  if (!assumeSucceeded) {
    forwardAwsEnv(dockerEnv);
    setContainerRegion(dockerEnv, containerRegion);
    applyProfileCredentialsOverlay(dockerEnv, args.profileCredentials, false);
    if (args.profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = args.profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = args.profileCredsFile.profileName;
    }
  }
}

export function assumeRoleFallbackWarning(args: {
  assumeRoleArn: string;
  purpose: string;
  error: unknown;
  profile: string | undefined;
  fallbackWithoutProfile: string;
}): string {
  const fallback = args.profile
    ? `--profile ${displayIdent(args.profile)}`
    : args.fallbackWithoutProfile;
  return (
    // cdkd-raw-beside-safe: `args.purpose` is a CALLER LITERAL -- this
    // function has two call sites and each passes a fixed string
    // (`'--sigv4 signing'` / `'the fromS3 bundle download'`). No argv and no
    // remote value reaches it, so it is the one operand on this line that
    // cannot carry anything. The other two both take a helper.
    `--assume-role: STS AssumeRole(${displayIdent(args.assumeRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) failed for ` +
    `${args.purpose}: ${describeLocalAwsFailureForWarn(args.error, 'STS AssumeRole')}. ` +
    `Falling back to ${fallback}.`
  );
}

export function resolveAssumeRoleArn(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined
): string | undefined {
  // Memoized so repeat calls in one run do not re-emit warnings.
  const hit = assumeRoleResolutionMemo.get(resolved);
  if (hit && hit.options === options && hit.loaded === loaded) return hit.value;
  const value = resolveAssumeRoleArnUncached(options, resolved, loaded);
  assumeRoleResolutionMemo.set(resolved, { options, loaded, value });
  return value;
}

const deployedRuntimeRoleArn = new WeakMap<ResolvedAgentCoreRuntime, string>();

/**
 * Never read in AWS Emulator mixed mode: the provider may be the emulator's, so the ARN may name
 * an emulator role.
 */
export async function primeDeployedRuntimeRoleArn(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  stateProvider: Pick<LocalStateProvider, 'resolveAgentCoreRuntimeRoleArn'> | undefined
): Promise<void> {
  if (options.assumeRole !== true || !loaded || !stateProvider?.resolveAgentCoreRuntimeRoleArn) {
    return;
  }
  if (mixedModeActive()) return;
  if (deployedRuntimeRoleArn.has(resolved)) return;
  if (resolved.roleArn !== undefined && isIamRoleArn(resolved.roleArn)) return;
  if (resolveExecutionRoleArnFromState(loaded, resolved.logicalId, 'RoleArn')) return;
  const physicalId = physicalIdOfType(
    loaded.resources,
    resolved.logicalId,
    'AWS::BedrockAgentCore::Runtime'
  );
  if (!physicalId) return;
  const liveArn = await stateProvider.resolveAgentCoreRuntimeRoleArn(physicalId);
  if (liveArn === undefined) return;
  // The provider is an interface a host may implement, so shape-check its ARN.
  if (!isIamRoleArn(liveArn)) {
    getLogger().warn(
      safeMsg`--assume-role: GetAgentRuntime for ${quotedOrDescribed(resolved.logicalId, 'logical id')} produced a value that is not a well-formed IAM role ARN: ` +
        safeMsg`${shellBoundedDisplay(displayIdent(liveArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}. Ignoring it.`
    );
    return;
  }
  deployedRuntimeRoleArn.set(resolved, liveArn);
}

const assumeRoleResolutionMemo = new WeakMap<
  ResolvedAgentCoreRuntime,
  {
    options: LocalInvokeAgentCoreOptions;
    loaded: LocalStateRecord | undefined;
    value: string | undefined;
  }
>();

function resolveAssumeRoleArnUncached(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined
): string | undefined {
  if (typeof options.assumeRole === 'string') {
    return explicitRoleArnOrThrow(
      '--assume-role',
      options.assumeRole,
      (message) => new CdkdError(message, 'LOCAL_INVOKE_AGENTCORE_ASSUME_ROLE_INVALID')
    );
  }
  if (options.assumeRole === true) {
    if (resolved.roleArn !== undefined && isIamRoleArn(resolved.roleArn)) return resolved.roleArn;
    if (resolved.roleArn?.startsWith('arn:')) {
      getLogger().warn(
        safeMsg`--assume-role: the template RoleArn for ${quotedOrDescribed(resolved.logicalId, 'logical id')} is not a well-formed IAM role ARN: ` +
          safeMsg`${shellBoundedDisplay(displayIdent(resolved.roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}. Ignoring it.`
      );
    }
    const live = deployedRuntimeRoleArn.get(resolved);
    if (live !== undefined) {
      getLogger().info(
        safeMsg`--assume-role: auto-resolved execution role from GetAgentRuntime: ${shellBoundedDisplay(displayIdent(live, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`
      );
      return live;
    }
    // Mixed mode: the record's roles are the emulator's, but the role is assumed in real AWS.
    if (loaded && stateRoleRecordIsEmulatorSide()) {
      getLogger().warn(mixedModeEmulatorRoleWarning("--assume-role '<arn>'"));
      return undefined;
    }
    if (loaded) {
      const fromState = resolveExecutionRoleArnFromState(loaded, resolved.logicalId, 'RoleArn');
      if (fromState) {
        getLogger().debug(
          safeMsg`--assume-role: resolved RoleArn from state: ${shellBoundedDisplay(displayIdent(fromState, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`
        );
        return fromState;
      }
    }
    getLogger().warn(
      "--assume-role passed without an ARN, but the runtime's RoleArn is not a literal ARN in the template " +
        (loaded
          ? 'and could not be resolved from the deployed stack state. '
          : 'and no --from-state or --from-cfn-stack state is available to resolve it. ') +
        safeMsg`${loaded && mixedModeActive() ? displaySafe(MIXED_MODE_NO_DEPLOYED_ROLE_READ) : ''}` +
        "Pass the ARN explicitly: --assume-role '<arn>'. " +
        "Falling back to the developer's shell credentials."
    );
  }
  return undefined;
}

export function forwardAwsEnv(env: Record<string, string>): void {
  const passThrough = [...AWS_CREDENTIAL_ENV_KEYS, 'AWS_REGION', 'AWS_DEFAULT_REGION'] as const;
  const regionKeys = new Set<string>(['AWS_REGION', 'AWS_DEFAULT_REGION']);
  for (const key of passThrough) {
    const value = process.env[key];
    if (value === undefined) continue;
    env[key] = regionKeys.has(key) ? canonicalizeRegion(value) : value;
  }
  // `--role-arn` overwrites the env credentials; restore the caller's so the agent never gets the
  // deploy role.
  applyCallerIdentityCredentials(env);
}

export async function assumeAgentCoreExecutionRole(
  roleArn: string,
  region: string | undefined,
  emulateRoleVia?: string
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  assertSendableRoleArn(
    roleArn,
    (m) => new CdkdError(m, 'LOCAL_INVOKE_AGENTCORE_ASSUME_ROLE_INVALID')
  );
  const { STSClient } = await import('@aws-sdk/client-sts');
  // Must be the caller's own identity, never the `--role-arn` role: these credentials go into the
  // container.
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: mixedModeActive() }),
    ...(region && { region }),
  });
  try {
    let response;
    try {
      response = await sts.send(
        sendableAssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `${getEmbedConfig().resourceNamePrefix}-invoke-agentcore-${Date.now()}`,
          DurationSeconds: 3600,
        })
      );
    } catch (err) {
      const emulated = await emulateRoleAfterDeniedAssume(err, {
        roleArn,
        region,
        realAws: mixedModeActive(),
        ...(emulateRoleVia !== undefined && { emulateRoleVia }),
        flag: '--assume-role',
        sessionNamePrefix: `${getEmbedConfig().resourceNamePrefix}-invoke-agentcore`,
      });
      if (emulated) return keepEmulatorIssuedCredentials(emulated);
      throw err;
    }
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new CdkdError(
        `AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) returned no usable credentials.`,
        'LOCAL_INVOKE_AGENTCORE_ASSUMEROLE_NO_CREDS'
      );
    }
    return keepEmulatorIssuedCredentials({
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    });
  } finally {
    sts.destroy();
  }
}
