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
type ResourceRecord = NonNullable<ImageResolutionContext['stateResources']>[string];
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
 * Whether `node` needs the account when substituted: `Ref AWS::AccountId`,
 * `${AWS::AccountId}` in an `Fn::Sub`, or an ARN the substitution must BUILD
 * from the account: a `Fn::GetAtt X.Arn` / `${X.Arn}` whose record lacks the
 * attribute (a recorded one is read as is; go-to-k/cdkd#8440). Whole tree:
 * the env substitution reads every arm.
 */
function readsAccount(node: unknown, records: Record<string, ResourceRecord> | undefined): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => readsAccount(n, records));
  const o = node as Record<string, unknown>;
  const builtArn = (lid: string, attr: string): boolean => {
    if (attr !== 'Arn') return false;
    const record = records?.[lid];
    const recorded = record?.attributes?.['Arn'];
    return record !== undefined && !(typeof recorded === 'string' && recorded.length > 0);
  };
  if (o['Ref'] === 'AWS::AccountId') return true;
  const sub = o['Fn::Sub'];
  const body = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  if (typeof body === 'string') {
    for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) {
      const key = m[1]!;
      if (key === 'AWS::AccountId') return true;
      const dot = key.indexOf('.');
      if (dot > 0 && builtArn(key.slice(0, dot), key.slice(dot + 1))) return true;
    }
  }
  const getAtt = o['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string' && typeof getAtt[1] === 'string') {
    if (builtArn(getAtt[0], getAtt[1])) return true;
  } else if (typeof getAtt === 'string' && getAtt.indexOf('.') > 0) {
    const dot = getAtt.indexOf('.');
    if (builtArn(getAtt.slice(0, dot), getAtt.slice(dot + 1))) return true;
  }
  return Object.values(o).some((v) => readsAccount(v, records));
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
 * A `RoleArn` is never substituted.
 */
export function agentCoreRunNeedsAccount(
  stack: StackInfo,
  runtimeLogicalId?: string,
  /** The loaded state record: a recorded ARN needs no account. */
  records?: Record<string, ResourceRecord>
): boolean {
  const resources = stack.template.Resources ?? {};
  return targetRuntimes(resources, runtimeLogicalId).some((r) => {
    const props = r.Properties ?? {};
    const uri = containerConfig(props)?.['ContainerUri'];
    const artifact = imageRepositoryReference(uri, resources)
      ? withContainerUri(props, 'image')['AgentRuntimeArtifact']
      : props['AgentRuntimeArtifact'];
    return [props['EnvironmentVariables'], props['AuthorizerConfiguration'], artifact].some((v) =>
      readsAccount(v, records)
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
  // A Join over a repository it cannot build names that cause, as `run-task`
  // does, not the generic "cannot resolve" (go-to-k/cdkd#8440).
  const gap =
    uri && typeof uri === 'object' && 'Fn::Join' in uri
      ? repositoryImageGap(uri, resources, imageContext)
      : undefined;
  if (gap) {
    const cause =
      gap.cause === 'no-account'
        ? 'The loaded stack state records the repository, but its URI could not be built: no account or region was resolved (check the AWS credentials and --region)'
        : formatSameStackRepoGap(imageContext, gap.repoLogicalId, getEmbedConfig().cliName);
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(rest.logicalId)} in ${displayIdent(original.stackName)} references same-stack ECR repository ${displayIdent(gap.repoLogicalId)} via Fn::Join. ` +
        `${displaySafe(cause)}, build via Runtime.fromAsset, or pin a literal / imported ECR image URI.`
    );
  }
  // The image alone: the authorizer is not read under the image's context.
  const image = resolveAgentCoreTarget(
    target,
    editRuntimes(stacks, (stackName, lid, props) => {
      if (stackName !== original.stackName || lid !== rest.logicalId) return props;
      const { AuthorizerConfiguration: _auth, ...noAuth } = props;
      return noAuth;
    }),
    imageContext
  );
  const { containerUri: _placeholder, ...withoutImage } = rest;
  return {
    ...withoutImage,
    stack: original,
    resource: resources[rest.logicalId] ?? rest.resource,
    ...(image.containerUri !== undefined && { containerUri: image.containerUri }),
  };
}
