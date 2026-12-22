import type { LocalStateRecord } from 'cdk-local';
import { getLogger } from '../../../utils/logger.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  imageRecordIsRealSide,
  imageRecordOnRunSide,
  realAwsException,
  stateRecordProvenance,
} from '../../../local/local-aws-wiring.js';
import {
  buildImageRepoPseudoParameters,
  imageRepositoryReference,
  memoizeAccountLookup,
  ownImagePseudoParameters,
  repositoryImageGap,
} from '../../../local/image-repo-pseudo.js';
import { formatSameStackRepoGap } from '../../../local/intrinsic-image.js';
import { isMultiKeyImage, mentionsAccountId } from '../../../local/image-intrinsic-walk.js';
import { getEmbedConfig } from 'cdk-local';
import { displayIdent, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  AGENTCORE_RUNTIME_TYPE,
  AgentCoreResolutionError,
  resolveAgentCoreTarget,
  type ResolvedAgentCoreRuntime,
} from '../../../local/agentcore-resolver.js';
import type { ImageResolutionContext } from '../../../local/intrinsic-image.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../types/resource.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';
import { resolveStackAccountId } from './env.js';

type PseudoParameters = NonNullable<ImageResolutionContext['pseudoParameters']>;
type AccountOptions = Pick<LocalInvokeAgentCoreOptions, 'profile' | 'fromState' | 'fromCfnStack'>;

export type AgentCoreImageContext = ImageResolutionContext & {
  imagePseudoParameters?: Record<string, PseudoParameters>;
  imageRealSideLogicalIds?: readonly string[];
};

export type AgentCoreAccountLookup = (
  realAws: boolean,
  region: string | undefined
) => Promise<string | undefined>;

export function createAgentCoreAccountLookup(
  options: AccountOptions,
  label: string
): AgentCoreAccountLookup {
  return memoizeAccountLookup(async (realAws, region) => {
    try {
      return await resolveStackAccountId(
        region,
        options.profile,
        options.fromState,
        options.fromCfnStack,
        realAws
      );
    } catch (err) {
      // cdkd-raw-beside-safe: the template is a `safeMsg` tag, which sanitizes
      // every interpolation, the label included.
      getLogger().warn(
        safeMsg`${label}: STS GetCallerIdentity failed: ${describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
          'A value referencing ${AWS::AccountId} may not resolve, and a same-stack ECR repository image URI cannot be built.'
      );
      return undefined;
    }
  });
}

function containerConfig(
  props: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const artifact = props?.['AgentRuntimeArtifact'];
  const container =
    artifact && typeof artifact === 'object'
      ? (artifact as Record<string, unknown>)['ContainerConfiguration']
      : undefined;
  return container && typeof container === 'object'
    ? (container as Record<string, unknown>)
    : undefined;
}

function containerUriOf(resource: TemplateResource | undefined): unknown {
  return containerConfig(resource?.Properties)?.['ContainerUri'];
}

function targetRuntimes(
  resources: Record<string, TemplateResource>,
  runtimeLogicalId: string | undefined
): TemplateResource[] {
  const hit = runtimeLogicalId === undefined ? undefined : resources[runtimeLogicalId];
  if (hit?.Type === AGENTCORE_RUNTIME_TYPE) return [hit];
  return Object.values(resources).filter((r) => r.Type === AGENTCORE_RUNTIME_TYPE);
}

/** Over-approximating the account need is deliberate: it costs only one extra STS call. */
export function agentCoreRunNeedsAccount(
  stack: StackInfo,
  runtimeLogicalId?: string,
  records?: Record<string, unknown>
): boolean {
  const resources = stack.template.Resources ?? {};
  return targetRuntimes(resources, runtimeLogicalId).some((r) => {
    const props = r.Properties ?? {};
    const uri = containerConfig(props)?.['ContainerUri'];
    if (isMultiKeyImage(uri)) return true;
    const ref = imageRepositoryReference(uri, resources, 'invoke-agentcore');
    const ownAccount =
      ref !== undefined && records !== undefined && Object.hasOwn(records, ref.repoLogicalId);
    const artifact = ownAccount
      ? withContainerUri(props, 'image')['AgentRuntimeArtifact']
      : props['AgentRuntimeArtifact'];
    return mentionsAccountId([
      props['EnvironmentVariables'],
      props['AuthorizerConfiguration'],
      artifact,
    ]);
  });
}

export function agentCoreTargetRuntimeId(target: string, stacks: StackInfo[]): string | undefined {
  try {
    return resolveAgentCoreTarget(
      target,
      editRuntimes(stacks, (_s, _l, props) => {
        const { AuthorizerConfiguration: _auth, ...rest } = props;
        return containerConfig(rest) ? withContainerUri(rest, PLACEHOLDER_URI) : rest;
      }),
      undefined
    ).logicalId;
  } catch {
    return undefined;
  }
}

export async function agentCoreImagePseudoParameters(
  candidate: StackInfo,
  loaded: LocalStateRecord,
  runPseudo: PseudoParameters | undefined,
  lookup: AgentCoreAccountLookup,
  runtimeLogicalId?: string
): Promise<Record<string, PseudoParameters>> {
  const resources = candidate.template.Resources ?? {};
  const { realSideLogicalIds } = stateRecordProvenance(loaded);
  return buildImageRepoPseudoParameters({
    images: targetRuntimes(resources, runtimeLogicalId).map(containerUriOf),
    resources,
    stateResources: loaded.resources,
    recordRegion: canonicalizeRegion(loaded.region),
    realAwsFor: (lid) => imageRecordIsRealSide(lid, realSideLogicalIds),
    run: { pseudo: runPseudo, side: realAwsException('STS') },
    lookupAccount: lookup,
    stackName: runPseudo?.stackName,
    consumer: 'invoke-agentcore',
  });
}

function withContainerUri(props: Record<string, unknown>, uri: string): Record<string, unknown> {
  const artifact = props['AgentRuntimeArtifact'] as Record<string, unknown>;
  return {
    ...props,
    AgentRuntimeArtifact: {
      ...artifact,
      ContainerConfiguration: { ...containerConfig(props), ContainerUri: uri },
    },
  };
}

function editRuntimes(
  stacks: readonly StackInfo[],
  edit: (
    stackName: string,
    logicalId: string,
    props: Record<string, unknown>
  ) => Record<string, unknown>
): StackInfo[] {
  return stacks.map((s) => {
    const resources = s.template.Resources ?? {};
    const next: Record<string, TemplateResource> = {};
    for (const [lid, r] of Object.entries(resources)) {
      next[lid] =
        r.Type === AGENTCORE_RUNTIME_TYPE
          ? { ...r, Properties: edit(s.stackName, lid, r.Properties ?? {}) }
          : r;
    }
    return { ...s, template: { ...s.template, Resources: next } };
  });
}

const PLACEHOLDER_URI = 'cdkd-image-placeholder:latest';

export function resolveAgentCoreTargetWithImageContext(
  target: string,
  stacks: StackInfo[],
  context: AgentCoreImageContext | undefined
): ResolvedAgentCoreRuntime {
  const probeStacks = editRuntimes(stacks, (_s, _l, props) =>
    containerConfig(props) ? withContainerUri(props, PLACEHOLDER_URI) : props
  );
  const rest = resolveAgentCoreTarget(target, probeStacks, context);
  const at = probeStacks.indexOf(rest.stack);
  const original =
    stacks[at] ?? stacks.find((s) => s.stackName === rest.stack.stackName) ?? rest.stack;
  const resources = original.template.Resources ?? {};
  const uri = containerUriOf(resources[rest.logicalId]);
  const own = ownImagePseudoParameters(uri, resources, 'invoke-agentcore', context);
  let imageContext: AgentCoreImageContext | undefined =
    own && context ? { ...context, pseudoParameters: own } : context;
  // A record read on the other side (mixed mode) must not build with the run's pseudo set: wrong
  // account.
  const ref = imageRepositoryReference(uri, resources, 'invoke-agentcore', context?.stateResources);
  if (
    !own &&
    context &&
    ref &&
    context.stateResources &&
    Object.hasOwn(context.stateResources, ref.repoLogicalId) &&
    !imageRecordOnRunSide(ref.repoLogicalId, context.imageRealSideLogicalIds)
  ) {
    const { pseudoParameters: _otherSide, ...rest } = context;
    imageContext = rest;
  }
  const refuse = (gap: NonNullable<ReturnType<typeof repositoryImageGap>>) => {
    const cause =
      gap.cause === 'no-account'
        ? 'The loaded stack state records the repository, but its URI could not be built: no account or region was resolved (check the AWS credentials and --region)'
        : formatSameStackRepoGap(imageContext, gap.repoLogicalId, getEmbedConfig().cliName);
    return new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(rest.logicalId)} in ${displayIdent(original.stackName)} references same-stack ECR repository ${displayIdent(gap.repoLogicalId)} via Fn::Join. ` +
        `${displaySafe(cause)}, build via Runtime.fromAsset, or pin a literal / imported ECR image URI.`
    );
  };
  let image: ResolvedAgentCoreRuntime;
  try {
    image = resolveAgentCoreTarget(
      target,
      editRuntimes(stacks, (stackName, lid, props) => {
        if (stackName !== original.stackName || lid !== rest.logicalId) return props;
        const { AuthorizerConfiguration: _auth, ...noAuth } = props;
        return noAuth;
      }),
      imageContext
    );
  } catch (err) {
    const gap =
      err instanceof AgentCoreResolutionError &&
      !!uri &&
      typeof uri === 'object' &&
      'Fn::Join' in uri
        ? repositoryImageGap(uri, resources, imageContext, 'invoke-agentcore')
        : undefined;
    if (!gap) throw err;
    throw refuse(gap);
  }
  const { containerUri: _placeholder, ...withoutImage } = rest;
  return {
    ...withoutImage,
    stack: original,
    resource: resources[rest.logicalId] ?? rest.resource,
    ...(image.containerUri !== undefined && { containerUri: image.containerUri }),
  };
}

export function agentCoreFallsBackToRunPseudo(
  candidate: StackInfo,
  runtimeLogicalId: string | undefined,
  context: AgentCoreImageContext
): boolean {
  const resources = candidate.template.Resources ?? {};
  return targetRuntimes(resources, runtimeLogicalId).some((r) => {
    const uri = containerUriOf(r);
    const ref = imageRepositoryReference(
      uri,
      resources,
      'invoke-agentcore',
      context.stateResources
    );
    return (
      ref !== undefined &&
      imageRecordOnRunSide(ref.repoLogicalId, context.imageRealSideLogicalIds) &&
      ownImagePseudoParameters(uri, resources, 'invoke-agentcore', context) === undefined
    );
  });
}
