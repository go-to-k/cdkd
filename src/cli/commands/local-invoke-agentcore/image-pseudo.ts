import type { LocalStateRecord } from 'cdk-local';
import { getLogger } from '../../../utils/logger.js';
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
  repositoryImageGap,
} from '../../../local/image-repo-pseudo.js';
import { formatSameStackRepoGap } from '../../../local/intrinsic-image.js';
import { walkImageIntrinsic } from '../../../local/image-intrinsic-walk.js';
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

/** `invoke-agentcore`'s image context, with each repository image's own pseudo parameters. */
export type AgentCoreImageContext = ImageResolutionContext & {
  /** See `EcsImageResolutionContext.imagePseudoParameters` (go-to-k/cdkd#8440). */
  imagePseudoParameters?: Record<string, PseudoParameters>;
};

/** `${AWS::AccountId}` per (side, partition), one STS call and one warning per pair. */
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

/**
 * Whether the env substitution of `node` reads `${AWS::AccountId}`: a
 * `Ref AWS::AccountId` or the placeholder in an `Fn::Sub` body. That is the
 * only account it consumes: cdk-local 0.174.1's `resolveGetAtt`
 * (`dist/local-studio-*.js`, `function resolveGetAtt`) reads a recorded
 * attribute and never builds one, and the account enters only through
 * `resolvePseudoParameter` (`Ref`, and the `Fn::Sub` placeholder in
 * `resolveSub`). The walk mirrors that substitution: `resolveSelect` resolves
 * its whole list (every element), and `resolveSub` reads only the variables
 * its body references.
 */
function substitutionReadsAccount(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(substitutionReadsAccount);
  const o = node as Record<string, unknown>;
  if (o['Ref'] === 'AWS::AccountId') return true;
  if ('Fn::Sub' in o) {
    const arg = o['Fn::Sub'];
    const body = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
    const vars =
      Array.isArray(arg) && arg[1] && typeof arg[1] === 'object' && !Array.isArray(arg[1])
        ? (arg[1] as Record<string, unknown>)
        : {};
    if (typeof body !== 'string') return false;
    for (const m of body.matchAll(/\$\{([^}]+)\}/g)) {
      const key = m[1]!;
      if (
        Object.hasOwn(vars, key) ? substitutionReadsAccount(vars[key]) : key === 'AWS::AccountId'
      ) {
        return true;
      }
    }
    return false;
  }
  return Object.values(o).some(substitutionReadsAccount);
}

/** Whether a (non-repository) image intrinsic reads `${AWS::AccountId}`, in the arm the image resolver selects. */
function imageReadsAccount(node: unknown): boolean {
  let account = false;
  const name = (key: string) => {
    if (key === 'AWS::AccountId') account = true;
  };
  walkImageIntrinsic(node, { ref: name, placeholder: name });
  return account;
}

/** The runtimes `--target` names, or every runtime when it names none. */
function targetRuntimes(
  resources: Record<string, TemplateResource>,
  runtimeLogicalId: string | undefined
): TemplateResource[] {
  const hit = runtimeLogicalId === undefined ? undefined : resources[runtimeLogicalId];
  if (hit?.Type === AGENTCORE_RUNTIME_TYPE) return [hit];
  return Object.values(resources).filter((r) => r.Type === AGENTCORE_RUNTIME_TYPE);
}

/**
 * Whether the run's own `${AWS::AccountId}` is read by a value of the target
 * runtime the resolver substitutes: its env, its authorizer, its artifact
 * (an `Fn::Sub` asset image, a fromS3 bucket), apart from a same-stack
 * repository `ContainerUri`, which builds with its own (go-to-k/cdkd#8440).
 * A `RoleArn` is never substituted, and a recorded or unrecorded ARN asks for
 * none (see {@link substitutionReadsAccount}).
 */
export function agentCoreRunNeedsAccount(stack: StackInfo, runtimeLogicalId?: string): boolean {
  const resources = stack.template.Resources ?? {};
  return targetRuntimes(resources, runtimeLogicalId).some((r) => {
    const props = r.Properties ?? {};
    const uri = containerConfig(props)?.['ContainerUri'];
    // The image through the image walk (a repository one builds with its own
    // account); every other value through the env substitution's.
    if (uri !== undefined && !imageRepositoryReference(uri, resources) && imageReadsAccount(uri)) {
      return true;
    }
    const artifact = withContainerUri(props, 'image')['AgentRuntimeArtifact'];
    return [props['EnvironmentVariables'], props['AuthorizerConfiguration'], artifact].some(
      substitutionReadsAccount
    );
  });
}

/**
 * The logical id of the runtime `target` names, found by the resolver itself
 * (every target form it accepts), or `undefined` when it names none. The
 * image and the authorizer are taken out first, so nothing is substituted or
 * warned about here.
 */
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

/**
 * The pseudo parameters each same-stack repository `ContainerUri` of
 * `candidate`'s runtimes builds with (go-to-k/cdkd#8440): the record's region
 * and the account of the side it was read from, the run's own on its side.
 */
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
  // Everything but the image, with the run's context; the image is a literal here.
  const probeStacks = editRuntimes(stacks, (_s, _l, props) =>
    containerConfig(props) ? withContainerUri(props, PLACEHOLDER_URI) : props
  );
  const rest = resolveAgentCoreTarget(target, probeStacks, context);
  const at = probeStacks.indexOf(rest.stack);
  const original =
    stacks[at] ?? stacks.find((s) => s.stackName === rest.stack.stackName) ?? rest.stack;
  const resources = original.template.Resources ?? {};
  const uri = containerUriOf(resources[rest.logicalId]);
  const ref = imageRepositoryReference(uri, resources);
  const byRepo = context?.imagePseudoParameters;
  let imageContext: AgentCoreImageContext | undefined = context;
  if (ref && byRepo && context) {
    const { pseudoParameters: _run, ...withoutRun } = context;
    const own = byRepo[ref.repoLogicalId];
    imageContext = own ? { ...withoutRun, pseudoParameters: own } : withoutRun;
  }
  // The image alone: the authorizer is not read under the image's context.
  // Attempted first; only a Join that did not reduce is named by its cause,
  // as `run-task` names it (`repositoryImageGap`, go-to-k/cdkd#8440).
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
      err instanceof AgentCoreResolutionError && uri && typeof uri === 'object' && 'Fn::Join' in uri
        ? repositoryImageGap(uri, resources, imageContext)
        : undefined;
    if (!gap) throw err;
    const cause =
      gap.cause === 'no-account'
        ? 'The loaded stack state records the repository, but its URI could not be built: no account or region was resolved (check the AWS credentials and --region)'
        : formatSameStackRepoGap(imageContext, gap.repoLogicalId, getEmbedConfig().cliName);
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(rest.logicalId)} in ${displayIdent(original.stackName)} references same-stack ECR repository ${displayIdent(gap.repoLogicalId)} via Fn::Join. ` +
        `${displaySafe(cause)}, build via Runtime.fromAsset, or pin a literal / imported ECR image URI.`
    );
  }
  const { containerUri: _placeholder, ...withoutImage } = rest;
  return {
    ...withoutImage,
    stack: original,
    resource: resources[rest.logicalId] ?? rest.resource,
    ...(image.containerUri !== undefined && { containerUri: image.containerUri }),
  };
}
