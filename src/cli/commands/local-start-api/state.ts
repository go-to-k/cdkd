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

/**
 * The key of the state record a Lambda substitutes from: its stack, and in AWS
 * Emulator mixed mode the services ITS `"real-aws"` exceptions name
 * (`Parameters` plus its own section, go-to-k/cdkd#6150). Two Lambdas of one
 * stack with different exceptions read different records: a function excepting
 * DynamoDB gets the real table's name, one that does not gets the emulator's —
 * the name each one's runtime addresses where its calls go. Outside mixed mode
 * it is the stack name alone.
 */
export function stateBundleKey(stackName: string, workload: AwsEmulatorWorkload): string {
  const real = awsEmulatorRealServices(workload);
  return real === undefined ? stackName : JSON.stringify([stackName, real]);
}

/**
 * Per-stack `--from-state` substitution input consumed by
 * {@link buildContainerSpec}. Built once per `synthesizeAndBuild` pass
 * — initial boot AND every hot-reload firing — by
 * {@link loadStateForRoutedStacks}. Empty (no stack-level entry) when
 * the stack's state could not be loaded or the user did not pass
 * `--from-state`.
 */
export interface StackStateBundle {
  /** With the record's mixed-mode provenance (go-to-k/cdkd#8382). */
  state: StackState & StateRecordProvenance;
  /**
   * The region the state was loaded from — the owning stack's region, used
   * first when resolving a `{{resolve:...}}` env value (issue #2056).
   */
  region?: string;
  /**
   * AWS pseudo parameters (account / region / partition / URL suffix).
   * `undefined` when none of the stack's reachable Lambdas has a
   * pseudo-parameter intrinsic in its env map (skips the STS hop) OR
   * the STS resolution failed (substitution still runs for non-`AWS::*`
   * refs).
   */
  pseudoParameters?: PseudoParameters;
  /**
   * Values of the stack's SSM-typed template parameters, by logical id
   * (go-to-k/cdkd#6307), and the ones that are SecureStrings. Absent when
   * the stack has none, or no reachable Lambda's env is intrinsic-valued.
   */
  parameters?: Record<string, string>;
  sensitiveParameters?: ReadonlySet<string>;
  /**
   * Per reachable Lambda (logical id) of this record whose template env is
   * intrinsic-valued, its deployed `Environment.Variables`, read while the
   * provider is alive (`--from-cfn-stack` only; go-to-k/cdkd#8377).
   * {@link buildContainerSpec} fills the keys static substitution left
   * unresolved from it.
   */
  deployedEnvByLambda?: ReadonlyMap<string, Record<string, string>>;
  /** The readback was withheld under finch (`deployedEnvWithheldByFinch`). */
  deployedEnvWithheld?: boolean;
  /**
   * `state.resources` with the uncaptured `Fn::GetAtt` attributes this
   * record's reachable Lambda envs read, read back under `--from-cfn-stack`
   * (go-to-k/cdkd#8431). Substitutes those envs only; absent when nothing
   * was read.
   */
  envResources?: StackState['resources'];
}

/**
 * Returns true when any value in the function's template env map is a
 * CFn intrinsic (non-primitive). Used to gate the pseudo-parameter STS
 * hop inside the `--from-state` flow: literal-only env maps don't need
 * the pseudo-parameter bag and shouldn't pay for an STS call. Mirrors
 * the same gating in `local-invoke/template-env.ts` (`envHasIntrinsicValue`) and
 * `ecs-task-resolver/needs.ts` (`containerHasIntrinsicEnvOrSecret`).
 */
export function envHasIntrinsicValue(templateEnv: Record<string, unknown> | undefined): boolean {
  if (!templateEnv) return false;
  for (const v of Object.values(templateEnv)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
    return true;
  }
  return false;
}

/**
 * Load deployed state for every stack that owns a routed Lambda. Once
 * per `synthesizeAndBuild` pass (initial boot + every reload), so a
 * Lambda's per-spec build does not pay one round-trip per Lambda. Per-
 * stack failures (no state, ambiguous region, bucket resolution error)
 * degrade to warn-and-fall-back via the active `LocalStateProvider` —
 * the affected stack's reachable Lambdas behave as if `--from-state` /
 * `--from-cfn-stack` were not set, while sibling stacks with loadable
 * state still substitute.
 *
 * Pseudo parameters are resolved per stack and only when at least one
 * reachable Lambda in that stack has an intrinsic-valued env entry
 * (gated via {@link envHasIntrinsicValue}). STS failures degrade to
 * warn and leave `pseudoParameters: undefined` — substitution still
 * runs for non-`AWS::*` refs.
 */
export async function loadStateForRoutedStacks(
  stacks: readonly StackInfo[],
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  options: LocalStartApiOptions,
  /** WebSocket APIs served too: their Lambdas read state like any routed one. */
  webSocketApis: readonly DiscoveredWebSocketApi[] = [],
  /** `--env-vars`: a key it replaces needs no deployed-env readback. */
  overrides?: EnvOverrideFile
): Promise<Map<string, StackStateBundle>> {
  const logger = getLogger();
  const out = new Map<string, StackStateBundle>();

  // Collect the set of (stackName, region) pairs that contain at least
  // one routed Lambda OR an attached authorizer Lambda. The stack
  // resolution is the spec build's (`lambdaOwners`: the route's own stack),
  // so we never load state for a stack whose Lambdas are not actually
  // reachable from the discovered API surface, and two stacks reusing a
  // construct id both load (#5181).
  const reachableStackNames = new Set<string>();
  // Per stack: does any reachable Lambda in it have an intrinsic-valued env
  // map — gates the per-stack STS hop.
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
  // A JWT authorizer whose Issuer / Audience waits on state
  // (go-to-k/cdkd#6419), a REST v1 Cognito authorizer whose ProviderARNs do,
  // and a route's intrinsic AuthorizationScopes or an authorizer's intrinsic
  // IdentityValidationExpression (go-to-k/cdkd#6717) need their own stack's
  // state even when no Lambda there is routed (an HTTP_PROXY or
  // service-integration route, or a Lambda in another stack).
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
  const stackHasIntrinsicEnv = (stackName: string): boolean => intrinsicEnvStacks.has(stackName);

  // Issue #606: route through `createLocalStateProvider` so the same
  // code path drives both `--from-state` (S3) and `--from-cfn-stack`
  // (CFn). One provider PER reachable stack — bare `--from-cfn-stack`
  // uses the cdkd stack name per routed stack, so the dispatcher needs
  // each stack's name at construction time. Each provider is disposed
  // after its `load` call returns so the AWS client tied to that
  // provider doesn't outlive the boot pass.
  //
  // Reject explicit `--from-cfn-stack <name>` when multiple cdkd stacks
  // are routed: the explicit name would apply to every routed stack
  // and silently misresolve `Ref` lookups when logical IDs happen to
  // collide between siblings (see local-state-source.ts for the
  // rationale). Bare `--from-cfn-stack` is safe because each routed
  // stack uses its own cdkd stack name.
  // A CDK nested stack counts with its top-level stack, which an explicit
  // `--from-cfn-stack <name>` names (go-to-k/cdk-local#986).
  rejectExplicitCfnStackWithMultipleStacks(
    options,
    new Set([...reachableStackNames].map((name) => name.split('~')[0])).size
  );
  // One load per (stack, routed set), grouped as cdk-local groups its own
  // multi-workload commands (go-to-k/cdk-local#905): each stack's shared names
  // for `UNNAMED_WORKLOAD` (`Parameters` exceptions only; the plain stack load
  // outside mixed mode), plus one per group of Lambdas whose own section
  // excepts a different set (`groupWorkloadsRoutedApart`). A Lambda then finds
  // its record by `stateBundleKey`.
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
      // A profile-only region still reaches the CloudFormation read.
      await resolveCfnFallbackRegion(options, stack.region),
      { workload }
    );
    if (!provider) continue;
    try {
      const loaded = await provider.load(stack.stackName, stack.region);
      if (!loaded) continue;

      // Synthesize a `StackState` shape from the provider's
      // `LocalStateRecord` so the downstream `buildContainerSpec` path
      // (which reads `stateBundle.state.resources`) keeps working
      // verbatim. Outputs is an unused field at this call site but
      // populated for completeness; the StackState `version` /
      // `lastModified` carry placeholder values — the
      // sync `substituteEnvVarsFromState` resolver only reads
      // `resources`.
      const syntheticState: StackState & StateRecordProvenance = {
        version: 1,
        stackName: stack.stackName,
        resources: loaded.resources,
        outputs: loaded.outputs,
        lastModified: 0,
        // Which records came from real AWS, in mixed mode: a role is assumed
        // in real AWS only off one of those (go-to-k/cdkd#8382).
        ...stateRecordProvenance(loaded),
      };
      const bundle: StackStateBundle = { state: syntheticState, region: loaded.region };
      if (stackHasIntrinsicEnv(stackName)) {
        const pseudo = await resolvePseudoParametersForStartApi(loaded.region, options);
        bundle.pseudoParameters = withDeployedStackName(pseudo, options, stack.stackName);
        // A `Ref` to an SSM-typed template parameter (go-to-k/cdkd#6307), read
        // by the provider for THIS load's workload, so mixed mode routes it by
        // that workload's exceptions.
        Object.assign(bundle, await templateSsmParameters(provider, stack.template));
      }
      // This record's reachable Lambdas and the env each substitutes: keys an
      // `--env-vars` override replaces are never read back nor filled, as in
      // `buildContainerSpec`.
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
      // An `Fn::GetAtt` the `--from-cfn-stack` record does not carry, read back
      // from the deployed resource while the provider is alive
      // (go-to-k/cdkd#8431). For the Lambda env only: `state.resources` stays
      // the loaded record, which the authorizers read, as cdk-local splits it.
      const envResources = await readBackStateAttributes(
        provider,
        loaded.resources,
        [...ownLambdas.values()].flatMap((env) => Object.values(env))
      );
      if (envResources !== loaded.resources) bundle.envResources = envResources;
      // Deployed-env fallback source, as cdk-local's `local start-api` reads
      // it: only the CFn provider implements `resolveDeployedFunctionEnv`
      // (`--from-state` records carry attributes, so `Fn::GetAtt` resolves
      // statically). One read per reachable Lambda of THIS record whose env
      // still has a key unresolved after the attribute read-back above: a
      // credential attribute it skips, or a read that failed (go-to-k/cdkd#8377,
      // go-to-k/cdkd#8431).
      // Under finch without the opt-in, a filled value would reach finch's own
      // argv: nothing is read, and `buildContainerSpec` warns which keys drop.
      if (provider.resolveDeployedFunctionEnv && deployedEnvWithheldByFinch()) {
        bundle.deployedEnvWithheld = true;
      } else if (provider.resolveDeployedFunctionEnv) {
        const deployedEnvByLambda = new Map<string, Record<string, string>>();
        for (const [logicalId, env] of ownLambdas) {
          // Not when the read-back left nothing for the fallback to fill: the
          // same substitution `buildContainerSpec` runs.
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
    // `namedEnvAwsRegion`: an `--aws-emulator` run's default region ranks below
    // the state record's (go-to-k/cdkd#6270).
    options.region ?? namedEnvAwsRegion() ?? process.env['AWS_DEFAULT_REGION'] ?? stateRegion
  );
  // Both state sources reach this resolver, so its warnings name the one in use.
  const sourceFlag = options.fromState ? '--from-state' : '--from-cfn-stack';
  let accountId: string | undefined;
  try {
    const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
    let sts: InstanceType<typeof STSClient>;
    if (!options.fromState) {
      // `ignoreAssumedRole` -- `${AWS::AccountId}` follows WHERE THE STACK WAS READ
      // (go-to-k/cdkd#5001): `--from-cfn-stack` reads it as the CALLER (#3240) and
      // CloudFormation sees only the caller's own account, so the account is the
      // caller's, never a `--role-arn` assumed for cdkd's own calls.
      const realAws = realAwsException('STS');
      sts = new STSClient({
        // Mixed mode: the account lookup follows the STS route — the emulator unless `Parameters` excepts STS (#6150).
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
        // Mixed mode: the account lookup follows the STS route — the emulator unless `Parameters` excepts STS (#6150).
        ...awsClientDefaults({ profile: options.profile, realAws: realAwsException('STS') }),
        ...(region && { region }),
        // `--profile` is the identity both state sources read through when no
        // role is published, so the account must be asked as it too.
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
