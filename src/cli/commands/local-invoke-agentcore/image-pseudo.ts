import type { LocalStateRecord } from 'cdk-local';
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
  memoizeAccountLookup,
} from '../../../local/image-repo-pseudo.js';
import {
  AGENTCORE_RUNTIME_TYPE,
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

/** `invoke-agentcore`'s image context, with each repository image's own pseudo parameters. */
export type AgentCoreImageContext = ImageResolutionContext & {
  /** See `EcsImageResolutionContext.imagePseudoParameters` (go-to-k/cdkd#8440). */
  imagePseudoParameters?: Record<string, PseudoParameters>;
};

/** `${AWS::AccountId}` per (side, region), one STS call and one warning per pair. */
export type AgentCoreAccountLookup = (
  realAws: boolean,
  region: string | undefined
) => Promise<string | undefined>;

/** The command's account lookup, shared by the run's and the image pseudo parameters. */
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

function hasIntrinsic(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasIntrinsic);
  const o = node as Record<string, unknown>;
  if (Object.keys(o).some((k) => k === 'Ref' || k.startsWith('Fn::'))) return true;
  return Object.values(o).some(hasIntrinsic);
}

/**
 * Whether the run's own `${AWS::AccountId}` can be read by anything: an
 * intrinsic in a runtime's properties (env, authorizer, an `Fn::Sub` asset
 * image, a fromS3 bucket), apart from a same-stack repository `ContainerUri`,
 * which builds with its own (go-to-k/cdkd#8440).
 */
export function agentCoreRunNeedsAccount(stack: StackInfo): boolean {
  const resources = stack.template.Resources ?? {};
  return Object.values(resources).some((r) => {
    if (r.Type !== AGENTCORE_RUNTIME_TYPE) return false;
    const props = r.Properties ?? {};
    const uri = containerConfig(props)?.['ContainerUri'];
    if (!imageRepositoryReference(uri, resources)) return hasIntrinsic(props);
    return hasIntrinsic(withContainerUri(props, 'image'));
  });
}

/**
 * The pseudo parameters each same-stack repository `ContainerUri` of
 * `candidate`'s runtimes builds with (go-to-k/cdkd#8440): the record's region
 * and the account of the side it was read from, the run's own on its side.
 */
export async function agentCoreImagePseudoParameters(
  candidate: StackInfo,
  loaded: LocalStateRecord,
  runPseudo: PseudoParameters | undefined,
  lookup: AgentCoreAccountLookup
): Promise<Record<string, PseudoParameters>> {
  const resources = candidate.template.Resources ?? {};
  const { realSideLogicalIds } = stateRecordProvenance(loaded);
  return buildImageRepoPseudoParameters({
    images: Object.values(resources)
      .filter((r) => r.Type === AGENTCORE_RUNTIME_TYPE)
      .map(containerUriOf),
    resources,
    stateResources: loaded.resources,
    recordRegion: canonicalizeRegion(loaded.region),
    realAwsFor: (lid) => imageRecordIsRealSide(lid, realSideLogicalIds),
    run: { pseudo: runPseudo, side: realAwsException('STS') },
    lookupAccount: lookup,
    stackName: runPseudo?.stackName,
  });
}

/** `props` with its `ContainerUri` replaced. */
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

/** `stacks` with each runtime's properties passed through `edit` (copies; the input is untouched). */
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

/**
 * `resolveAgentCoreTarget` with the image and the rest kept apart
 * (go-to-k/cdkd#8440). The runtime is found by the resolver itself (every
 * target form it accepts), and everything but the image (the JWT authorizer
 * above all) resolves with the run's pseudo parameters. When the runtime's
 * `ContainerUri` references a same-stack repository with a record, the image
 * alone resolves with that repository's own pseudo parameters.
 */
export function resolveAgentCoreTargetWithImageContext(
  target: string,
  stacks: StackInfo[],
  context: AgentCoreImageContext | undefined
): ResolvedAgentCoreRuntime {
  const byRepo = context?.imagePseudoParameters;
  if (!byRepo) return resolveAgentCoreTarget(target, stacks, context);
  // Everything but the image, with the run's context; the image is a literal here.
  const probeStacks = editRuntimes(stacks, (_s, _l, props) =>
    containerConfig(props) ? withContainerUri(props, PLACEHOLDER_URI) : props
  );
  const rest = resolveAgentCoreTarget(target, probeStacks, context);
  const at = probeStacks.indexOf(rest.stack);
  const original =
    stacks[at] ?? stacks.find((s) => s.stackName === rest.stack.stackName) ?? rest.stack;
  const resources = original.template.Resources ?? {};
  const ref = imageRepositoryReference(containerUriOf(resources[rest.logicalId]), resources);
  if (!ref) return resolveAgentCoreTarget(target, stacks, context);
  const { pseudoParameters: _run, ...withoutRun } = context;
  const own = byRepo[ref.repoLogicalId];
  // The image alone: the authorizer is not read under the image's context.
  const image = resolveAgentCoreTarget(
    target,
    editRuntimes(stacks, (stackName, lid, props) => {
      if (stackName !== original.stackName || lid !== rest.logicalId) return props;
      const { AuthorizerConfiguration: _auth, ...noAuth } = props;
      return noAuth;
    }),
    own ? { ...withoutRun, pseudoParameters: own } : withoutRun
  );
  return {
    ...rest,
    stack: original,
    resource: resources[rest.logicalId] ?? rest.resource,
    ...(image.containerUri !== undefined && { containerUri: image.containerUri }),
  };
}
