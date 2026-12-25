import { getLogger } from '../../../utils/logger.js';
import {
  realAwsException,
  stateRecordProvenance,
  type StateRecordProvenance,
} from '../../../local/local-aws-wiring.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import {
  createLocalStateProvider,
  rejectExplicitCfnStackWithMultipleStacks,
  resolveCfnFallbackRegion,
  withDeployedStackName,
} from '../local-state-source.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { StackState } from '../../../types/state.js';
import {
  substituteEnvVarsFromState,
  type PseudoParameters,
} from '../../../local/state-resolver.js';
import { templateSsmParameters } from '../../../local/state-ssm-parameters.js';
import { derivePartitionAndUrlSuffix } from '../../../local/ecs-task-resolver.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { namedEnvAwsRegion } from '../../../utils/emulator-default-region.js';
import type { DiscoveredRoute } from '../../../local/route-discovery.js';
import type { DiscoveredWebSocketApi } from '../../../local/websocket-route-discovery.js';
import { resolveEnvVars, type EnvOverrideFile } from '../../../local/env-resolver.js';
import type { RouteWithAuth } from '../../../local/authorizer-resolver.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import type { LocalStartApiOptions } from './types.js';
import { reachedLambdas, lambdaOwners } from './served-lambdas.js';
import { getTemplateEnv } from './env.js';
import { deployedEnvWithheldByFinch, physicalIdOfType } from '../../../local/deployed-env-fill.js';
import {
  awsEmulatorRealServices,
  groupWorkloadsRoutedApart,
  keysOverriddenBy,
  UNNAMED_WORKLOAD,
  withoutKeys,
  type AwsEmulatorWorkload,
} from 'cdk-local/internal';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import { readBackStateAttributes } from '../../../local/state-attribute-readback.js';

export function stateBundleKey(stackName: string, workload: AwsEmulatorWorkload): string {
  const real = awsEmulatorRealServices(workload);
  return real === undefined ? stackName : JSON.stringify([stackName, real]);
}

/** An API Gateway REST / HTTP API id; anything else keeps the unknown-id over-deny. */
const API_GATEWAY_ID = /^[a-z0-9]{10}$/;

/**
 * Carry each Lambda-authorized route's deployed API id from the loaded state, so the method ARN
 * the authorizer's policy is matched against names the deployed API (cdk-local `withDeployedApiIds`).
 */
export function withDeployedApiIds(
  routesWithAuth: RouteWithAuth[],
  stateByStack: ReadonlyMap<string, StackStateBundle>
): RouteWithAuth[] {
  return routesWithAuth.map((entry) => {
    const kind = entry.authorizer?.kind;
    if (kind !== 'lambda-token' && kind !== 'lambda-request') return entry;
    const { apiStackName, apiLogicalId } = entry.route;
    if (apiStackName === undefined || apiLogicalId === undefined) return entry;
    const physicalId = stateByStack.get(stateBundleKey(apiStackName, UNNAMED_WORKLOAD))?.state
      .resources[apiLogicalId]?.physicalId;
    if (typeof physicalId !== 'string' || !API_GATEWAY_ID.test(physicalId)) return entry;
    return { ...entry, route: { ...entry.route, deployedApiId: physicalId } };
  });
}

export interface StackStateBundle {
  state: StackState & StateRecordProvenance;
  region?: string;
  pseudoParameters?: PseudoParameters;
  parameters?: Record<string, string>;
  sensitiveParameters?: ReadonlySet<string>;
  deployedEnvByLambda?: ReadonlyMap<string, Record<string, string>>;
  deployedEnvWithheld?: boolean;
  envResources?: StackState['resources'];
}

export function envHasIntrinsicValue(templateEnv: Record<string, unknown> | undefined): boolean {
  if (!templateEnv) return false;
  for (const v of Object.values(templateEnv)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
    return true;
  }
  return false;
}

export async function loadStateForRoutedStacks(
  stacks: readonly StackInfo[],
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  options: LocalStartApiOptions,
  webSocketApis: readonly DiscoveredWebSocketApi[] = [],
  overrides?: EnvOverrideFile
): Promise<Map<string, StackStateBundle>> {
  const logger = getLogger();
  const out = new Map<string, StackStateBundle>();

  const reachableStackNames = new Set<string>();
  const intrinsicEnvStacks = new Set<string>();
  for (const ref of reachedLambdas(routes, routesWithAuth, webSocketApis)) {
    for (const owner of lambdaOwners(ref, stacks)) {
      reachableStackNames.add(owner.stackName);
      const resource = owner.template.Resources?.[ref.logicalId];
      if (resource && envHasIntrinsicValue(getTemplateEnv(resource))) {
        intrinsicEnvStacks.add(owner.stackName);
      }
    }
  }
  const jwtAuthorizerStacks = new Set<string>();
  const addAuthorizerStack = (stackName: string): void => {
    jwtAuthorizerStacks.add(stackName);
    reachableStackNames.add(stackName);
  };
  for (const { authorizer } of routesWithAuth) {
    if ((authorizer?.kind === 'jwt' || authorizer?.kind === 'cognito') && authorizer.pending) {
      addAuthorizerStack(authorizer.pending.stackName);
    }
    if (
      (authorizer?.kind === 'jwt' || authorizer?.kind === 'cognito') &&
      authorizer.scopes?.state === 'unresolved'
    ) {
      addAuthorizerStack(authorizer.scopes.stackName);
    }
    if (
      (authorizer?.kind === 'lambda-token' || authorizer?.kind === 'cognito') &&
      authorizer.identityValidation?.state === 'unresolved'
    ) {
      addAuthorizerStack(authorizer.identityValidation.stackName);
    }
  }
  // The deployed API id of a Lambda-authorized route lives in the API's own stack, which may own no
  // reached Lambda. An explicit `--from-cfn-stack <name>` names one stack only, so a stack outside
  // it is not read (its routes keep the unknown-id over-deny).
  const apiIdStacks = new Set<string>();
  for (const { route, authorizer } of routesWithAuth) {
    if (authorizer?.kind !== 'lambda-token' && authorizer?.kind !== 'lambda-request') continue;
    const stackName = route.apiStackName;
    if (stackName === undefined) continue;
    if (typeof options.fromCfnStack === 'string' && !reachableStackNames.has(stackName)) continue;
    apiIdStacks.add(stackName);
  }
  const stackHasIntrinsicEnv = (stackName: string): boolean => intrinsicEnvStacks.has(stackName);

  // A nested stack (`<top>~<child>`) counts as its top-level stack.
  rejectExplicitCfnStackWithMultipleStacks(
    options,
    new Set([...reachableStackNames].map((name) => name.split('~')[0])).size
  );
  const loads = new Map<string, { stackName: string; workload: AwsEmulatorWorkload }>();
  const lambdas: { stackName: string; workload: AwsEmulatorWorkload }[] = [];
  for (const ref of reachedLambdas(routes, routesWithAuth, webSocketApis)) {
    for (const owner of lambdaOwners(ref, stacks)) {
      const resource = owner.template.Resources?.[ref.logicalId];
      lambdas.push({
        stackName: owner.stackName,
        workload: {
          logicalId: ref.logicalId,
          cdkPath: resource ? readCdkPathOrUndefined(resource) : undefined,
        },
      });
    }
  }
  for (const { stackName } of [
    ...lambdas,
    ...[...jwtAuthorizerStacks].map((n) => ({ stackName: n })),
    ...[...apiIdStacks].map((n) => ({ stackName: n })),
  ]) {
    const key = stateBundleKey(stackName, UNNAMED_WORKLOAD);
    if (!loads.has(key)) loads.set(key, { stackName, workload: UNNAMED_WORKLOAD });
  }
  for (const group of groupWorkloadsRoutedApart(lambdas, (l) => l.workload)) {
    for (const { stackName } of group.items) {
      const key = stateBundleKey(stackName, group.workload);
      if (!loads.has(key)) loads.set(key, { stackName, workload: group.workload });
    }
  }
  for (const [key, { stackName, workload }] of loads) {
    const stack = stacks.find((s) => s.stackName === stackName);
    if (!stack) continue;
    const provider = createLocalStateProvider(
      options,
      stack.stackName,
      await resolveCfnFallbackRegion(options, stack.region),
      { workload }
    );
    if (!provider) continue;
    try {
      const loaded = await provider.load(stack.stackName, stack.region);
      if (!loaded) continue;

      const syntheticState: StackState & StateRecordProvenance = {
        version: 1,
        stackName: stack.stackName,
        resources: loaded.resources,
        outputs: loaded.outputs,
        lastModified: 0,
        ...stateRecordProvenance(loaded),
      };
      const bundle: StackStateBundle = { state: syntheticState, region: loaded.region };
      if (stackHasIntrinsicEnv(stackName)) {
        const pseudo = await resolvePseudoParametersForStartApi(loaded.region, options);
        bundle.pseudoParameters = withDeployedStackName(pseudo, options, stack.stackName);
        Object.assign(bundle, await templateSsmParameters(provider, stack.template));
      }
      const ownLambdas = new Map<string, Record<string, unknown>>();
      for (const l of lambdas) {
        const logicalId = l.workload.logicalId;
        if (logicalId === undefined || ownLambdas.has(logicalId)) continue;
        if (l.stackName !== stackName || stateBundleKey(stackName, l.workload) !== key) continue;
        const resource = stack.template.Resources?.[logicalId];
        if (!resource || resource.Type !== 'AWS::Lambda::Function') continue;
        const declared = getTemplateEnv(resource);
        const overridden = keysOverriddenBy(
          declared,
          (env) => resolveEnvVars(logicalId, l.workload.cdkPath, env, overrides).resolved
        );
        const env = declared && withoutKeys(declared, overridden);
        if (!envHasIntrinsicValue(env)) continue;
        ownLambdas.set(logicalId, env!);
      }
      // `state.resources` stays as loaded for the authorizers; read-back attributes apply to
      // Lambda env only.
      const envResources = await readBackStateAttributes(
        provider,
        loaded.resources,
        [...ownLambdas.values()].flatMap((env) => Object.values(env))
      );
      if (envResources !== loaded.resources) bundle.envResources = envResources;
      // Under finch without the opt-in, a filled value would reach finch's argv, so nothing is
      // read.
      if (provider.resolveDeployedFunctionEnv && deployedEnvWithheldByFinch()) {
        bundle.deployedEnvWithheld = true;
      } else if (provider.resolveDeployedFunctionEnv) {
        const deployedEnvByLambda = new Map<string, Record<string, string>>();
        for (const [logicalId, env] of ownLambdas) {
          const { audit } = substituteEnvVarsFromState(env, {
            resources: envResources,
            ...(bundle.pseudoParameters && { pseudoParameters: bundle.pseudoParameters }),
            ...(bundle.parameters && { parameters: bundle.parameters }),
            ...(bundle.sensitiveParameters && { sensitiveParameters: bundle.sensitiveParameters }),
          });
          if (audit.unresolved.length === 0) continue;
          const physicalId = physicalIdOfType(loaded.resources, logicalId, 'AWS::Lambda::Function');
          if (!physicalId) continue;
          const deployedEnv = await provider.resolveDeployedFunctionEnv(physicalId);
          if (deployedEnv) deployedEnvByLambda.set(logicalId, deployedEnv);
        }
        if (deployedEnvByLambda.size > 0) bundle.deployedEnvByLambda = deployedEnvByLambda;
      }
      out.set(key, bundle);
      logger.debug(`${provider.label}: loaded state for ${stackName} (${loaded.region})`);
    } finally {
      provider.dispose();
    }
  }
  return out;
}

/**
 * Build the AWS pseudo-parameter bag for `--from-state` env-var
 * substitution. Mirrors `resolvePseudoParametersForInvoke` in
 * `local-invoke.ts` byte-for-byte — kept inlined here rather than
 * extracted into a shared helper because the two call sites differ in
 * region precedence (this one is per-stack so the resolved state
 * region takes priority).
 *
 * Region precedence: `--region` > `AWS_REGION` > `AWS_DEFAULT_REGION` >
 * the state record's region (returned by the active `LocalStateProvider`).
 *
 * The resolved region is CANONICALIZED (issue #1795) before anything consumes
 * it. That covers all four sources — `--region`, both env vars, and the state
 * record's region — and all three consumers: the STS client built for
 * `${AWS::AccountId}`, the `${AWS::URLSuffix}` / `${AWS::Partition}`
 * derivation, and the `${AWS::Region}` value itself.
 *
 * `${AWS::AccountId}` follows where the stack was read (issue
 * go-to-k/cdkd#5001): under `--from-state` it is the DEPLOY account (the
 * `--role-arn` role's when one is published); under `--from-cfn-stack`, which
 * reads as the caller and sees only the caller's account, it is the caller's.
 *
 * @internal exported for unit tests.
 */
export async function resolvePseudoParametersForStartApi(
  stateRegion: string,
  options: LocalStartApiOptions
): Promise<PseudoParameters | undefined> {
  const logger = getLogger();
  const region = canonicalizeRegion(
    options.region ?? namedEnvAwsRegion() ?? process.env['AWS_DEFAULT_REGION'] ?? stateRegion
  );
  const sourceFlag = options.fromState ? '--from-state' : '--from-cfn-stack';
  let accountId: string | undefined;
  try {
    const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
    let sts: InstanceType<typeof STSClient>;
    if (!options.fromState) {
      // `--from-cfn-stack` reads as the caller, so the account ID must be the caller's, not the
      // `--role-arn` role's.
      const realAws = realAwsException('STS');
      sts = new STSClient({
        ...awsClientDefaults({
          profile: options.profile,
          ignoreAssumedRole: true,
          realAws,
        }),
        ...(region && { region }),
        ...(options.profile && { profile: options.profile }),
      });
    } else {
      // cdkd-local-role-identity: `--from-state` read the state record as the `--role-arn`
      // role when one is published (go-to-k/cdkd#3230), so `${AWS::AccountId}` is the DEPLOY
      // account, asked through `awsClientDefaults` as that role (go-to-k/cdkd#5001). Only the
      // account ID is taken; no credential reaches the emulated function.
      sts = new STSClient({
        ...awsClientDefaults({ profile: options.profile, realAws: realAwsException('STS') }),
        ...(region && { region }),
        ...(options.profile && { profile: options.profile }),
      });
    }
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      accountId = identity.Account;
    } finally {
      sts.destroy();
    }
  } catch (err) {
    // cdkd-raw-beside-safe: `sourceFlag` is one of two caller literals
    // ('--from-state' / '--from-cfn-stack'), so it cannot carry anything.
    logger.warn(
      `${sourceFlag}: resolver needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
        'Substitution will be skipped for AWS::AccountId; affected env entries will be dropped with per-key warnings.'
    );
  }
  const partitionAndSuffix = region ? derivePartitionAndUrlSuffix(region) : undefined;
  const bag: PseudoParameters = {
    ...(accountId !== undefined && { accountId }),
    ...(region !== undefined && { region }),
    ...(partitionAndSuffix && {
      partition: partitionAndSuffix.partition,
      urlSuffix: partitionAndSuffix.urlSuffix,
    }),
  };
  return Object.keys(bag).length === 0 ? undefined : bag;
}
