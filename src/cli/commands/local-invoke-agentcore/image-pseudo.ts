import { listTargets, type LocalStateRecord } from 'cdk-local';
import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  imageRecordIsRealSide,
  realAwsException,
  stateRecordProvenance,
} from '../../../local/local-aws-wiring.js';
import {
  buildImageRepoPseudoParameters,
  imageRepositoryReference,
} from '../../../local/image-repo-pseudo.js';
import { AGENTCORE_RUNTIME_TYPE } from '../../../local/agentcore-resolver.js';
import type { ImageResolutionContext } from '../../../local/intrinsic-image.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../types/resource.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';
import { resolveStackAccountId } from './env.js';

type PseudoParameters = NonNullable<ImageResolutionContext['pseudoParameters']>;

/** `invoke-agentcore`'s image context, with each repository image's own pseudo parameters. */
export type AgentCoreImageContext = ImageResolutionContext & {
  /** See `EcsImageResolutionContext.imagePseudoParameters` (go-to-k/cdkd#8440). */
  imagePseudoParameters?: Record<string, PseudoParameters>;
};

function containerUriOf(resource: TemplateResource | undefined): unknown {
  const artifact = resource?.Properties?.['AgentRuntimeArtifact'];
  const container =
    artifact && typeof artifact === 'object'
      ? (artifact as Record<string, unknown>)['ContainerConfiguration']
      : undefined;
  return container && typeof container === 'object'
    ? (container as Record<string, unknown>)['ContainerUri']
    : undefined;
}

/**
 * The pseudo parameters each same-stack repository `ContainerUri` of
 * `candidate`'s runtimes builds with (go-to-k/cdkd#8440): the record's region
 * and the account of the side it was read from. `runAccountId` is the account
 * the run already asked through the `Parameters` STS route, reused for a
 * record on that side.
 */
export async function agentCoreImagePseudoParameters(
  candidate: StackInfo,
  loaded: LocalStateRecord,
  options: Pick<LocalInvokeAgentCoreOptions, 'profile' | 'fromState' | 'fromCfnStack'>,
  runAccountId: string | undefined
): Promise<Record<string, PseudoParameters>> {
  const resources = candidate.template.Resources ?? {};
  const runSide = realAwsException('STS');
  const { realSideLogicalIds } = stateRecordProvenance(loaded);
  return buildImageRepoPseudoParameters({
    images: Object.values(resources)
      .filter((r) => r.Type === AGENTCORE_RUNTIME_TYPE)
      .map(containerUriOf),
    resources,
    stateResources: loaded.resources,
    recordRegion: canonicalizeRegion(loaded.region),
    realAwsFor: (lid) => imageRecordIsRealSide(lid, realSideLogicalIds),
    lookupAccount: async (realAws, region) => {
      if (realAws === runSide && runAccountId !== undefined) return runAccountId;
      try {
        return await resolveStackAccountId(
          region,
          options.profile,
          options.fromState,
          options.fromCfnStack,
          realAws
        );
      } catch (err) {
        getLogger().warn(
          safeMsg`A same-stack ECR repository image needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
            'Its image URI cannot be built.'
        );
        return undefined;
      }
    },
  });
}

/**
 * The context `resolveAgentCoreTarget` resolves `target` with: when the
 * runtime's `ContainerUri` references a same-stack repository, that
 * repository's own pseudo parameters replace the run's (go-to-k/cdkd#8440).
 * The resolver reads one context for the image and the JWT authorizer, so an
 * authorizer of such a runtime sees the record's region too, where the stack
 * was deployed.
 */
export function agentCoreTargetContext(
  target: string,
  stacks: readonly StackInfo[],
  context: AgentCoreImageContext | undefined
): AgentCoreImageContext | undefined {
  const byRepo = context?.imagePseudoParameters;
  if (!byRepo) return context;
  const hits = listTargets([...stacks]).agentCoreRuntimes.filter(
    (e) => e.qualifiedId === target || e.displayPath === target || e.logicalId === target
  );
  if (hits.length !== 1) return context;
  const resources = stacks.find((s) => s.stackName === hits[0]!.stackName)?.template.Resources;
  const ref = imageRepositoryReference(
    containerUriOf(resources?.[hits[0]!.logicalId]),
    resources ?? {}
  );
  if (!ref) return context;
  const { pseudoParameters: _run, ...rest } = context;
  const own = byRepo[ref.repoLogicalId];
  return own ? { ...rest, pseudoParameters: own } : rest;
}
