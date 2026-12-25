import { EcsTaskResolutionError } from 'cdk-local/internal';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import {
  hasEcrRegistryHostLabels,
  looksLikeEcrHostWithForeignSuffix,
  parseEcrRegistryHost,
} from '../../utils/ecr-uri.js';
import { getLogger } from '../../utils/logger.js';
import { displayIdent } from '../../utils/display-safe.js';
import { IMAGE_OPERAND_RULE, isDockerImageOperand } from '../../utils/docker-cmd.js';
import {
  formatSameStackRepoGap,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
} from '../intrinsic-image.js';
import {
  imageRepositoryReference,
  ownImagePseudoParameters,
  repositoryImageGap,
} from '../image-repo-pseudo.js';
import { imageRecordOnRunSide } from '../local-aws-wiring.js';
import { isRecognizedImage } from '../image-intrinsic-walk.js';
import type { ResolvedEcsTask, ResolvedEcsImage, EcsImageResolutionContext } from './types.js';

export const CDK_ASSET_IMAGE_REPO_RE = /(?:cdk-[a-z0-9]+|cdkd)-container-assets-/;

export function extractEcrRepoComponent(uri: string): string | undefined {
  const slash = uri.indexOf('/');
  if (slash <= 0) return undefined;
  const host = uri.slice(0, slash);
  if (!hasEcrRegistryHostLabels(host)) return undefined;
  let repo = uri.slice(slash + 1);
  const at = repo.indexOf('@');
  if (at !== -1) repo = repo.slice(0, at);
  const colon = repo.lastIndexOf(':');
  if (colon !== -1) repo = repo.slice(0, colon);
  return repo.length > 0 ? repo : undefined;
}

function isCdkAssetImageUri(uri: string, cdkAssetContainerRepo?: string): boolean {
  if (CDK_ASSET_IMAGE_REPO_RE.test(uri)) return true;
  if (cdkAssetContainerRepo === undefined) return false;
  return extractEcrRepoComponent(uri) === cdkAssetContainerRepo;
}

/** Never throws on an unresolvable image: it is deferred so `--image-override` can replace it. */
export function parseContainerImage(
  raw: unknown,
  containerName: string,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  stack: StackInfo,
  baseContext?: EcsImageResolutionContext
): ResolvedEcsImage {
  const image = parseImage(raw, containerName, taskLogicalId, resources, stack, baseContext);
  if ((image.kind === 'public' || image.kind === 'ecr') && !isDockerImageOperand(image.uri)) {
    return unresolvedImage(
      // cdkd-raw-beside-safe: `IMAGE_OPERAND_RULE` is a module constant.
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has the Image ${displayIdent(image.uri)}, ` +
        `which is not a valid image reference: ${IMAGE_OPERAND_RULE}. ` +
        'Fix the Image in the CDK app and re-synthesize, or pass --image-override <dockerfile> to build the image from local source.'
    );
  }
  return image;
}

function parseImage(
  raw: unknown,
  containerName: string,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  _stack: StackInfo,
  baseContext?: EcsImageResolutionContext
): ResolvedEcsImage {
  const context = imageResolutionContext(raw, resources, baseContext);
  const ownSet = ownImagePseudoParameters(raw, resources, 'run-task', baseContext) !== undefined;
  // Attributes are built from a repository record only with its own pseudo set, never the run's
  // (wrong region URI).
  const derive = isRecognizedImage(raw) && ownSet;
  const getAttImage = tryResolveImageGetAtt(raw, resources, context, derive);
  if (getAttImage?.kind === 'resolved') {
    return classifyResolvedImage(getAttImage.uri, context?.cdkAssetContainerRepo);
  }
  if (getAttImage?.kind === 'needs-state') {
    return sameStackEcrImage(containerName, taskLogicalId, getAttImage.repoLogicalId, context);
  }

  const joinResolved = tryResolveImageFnJoin(
    derive ? withRecordedSubAttributes(raw, resources, context) : raw,
    resources,
    context
  );
  if (joinResolved.kind === 'resolved') {
    return classifyResolvedImage(joinResolved.uri, context?.cdkAssetContainerRepo);
  }
  if (joinResolved.kind === 'needs-state') {
    return sameStackEcrImage(
      containerName,
      taskLogicalId,
      joinResolved.repoLogicalId,
      context,
      ' via Fn::Join'
    );
  }
  const elementsUnresolved =
    joinResolved.kind === 'not-applicable' ||
    (joinResolved.kind === 'unsupported-join' &&
      joinResolved.reason === 'one or more Fn::Join elements could not be resolved');
  const isJoin = !!raw && typeof raw === 'object' && 'Fn::Join' in raw;
  const gap =
    elementsUnresolved && isJoin
      ? repositoryImageGap(raw, resources, context, 'run-task')
      : undefined;
  if (gap) {
    return sameStackEcrImage(
      containerName,
      taskLogicalId,
      gap.repoLogicalId,
      context,
      ' via Fn::Join'
    );
  }
  if (joinResolved.kind === 'unsupported-join') {
    return unresolvedImage(
      `Container '${containerName}' in task '${taskLogicalId}' has an unsupported Fn::Join Image shape: ${joinResolved.reason}. ` +
        'cdkd local run-task recognizes the canonical CDK 2.x ContainerImage.fromEcrRepository Fn::Join shape ' +
        '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
    );
  }

  const flat = extractImageString(raw);
  if (!flat) {
    return unresolvedImage(
      `Container '${containerName}' in task '${taskLogicalId}' has an unparseable Image property. ` +
        'cdkd local run-task v1 supports flat string images, single-key Fn::Sub bodies, and CDK-asset Image references.'
    );
  }

  if (isCdkAssetImageUri(flat, context?.cdkAssetContainerRepo)) {
    const hashMatch = /:([a-f0-9]{8,})$/.exec(flat);
    const out: ResolvedEcsImage = { kind: 'cdk-asset' };
    if (hashMatch) out.assetHash = hashMatch[1]!;
    return out;
  }

  const placeheld = substituteImagePlaceholders(flat, resources, context);
  const substituted = derive
    ? substituteRecordedRepositoryAttributes(placeheld, resources, context)
    : placeheld;

  // Check leftover `${...}` before the ECR match: a placeholder in the path still matches the host
  // and yields a broken URI.
  if (substituted.includes('${')) {
    const unresolvedRepoRef = findUnresolvedEcrRepositoryRef(substituted, resources);
    if (unresolvedRepoRef) {
      return sameStackEcrImage(containerName, taskLogicalId, unresolvedRepoRef, context);
    }
    if (substituted.includes('AWS::')) {
      return unresolvedImage(
        `Container '${containerName}' in task '${taskLogicalId}' has an Image that references AWS pseudo parameters (${substituted}). ` +
          'cdkd could not resolve them: confirm AWS credentials are configured so STS GetCallerIdentity succeeds, ' +
          'and that --region / AWS_REGION names the target region. ' +
          'Workaround: build the image locally (ContainerImage.fromAsset) or pin a public image.'
      );
    }
    return unresolvedImage(
      `Container '${containerName}' in task '${taskLogicalId}' has an Image with unresolved \${...} placeholders (${substituted}). ` +
        'cdkd local run-task v1 only resolves AWS pseudo parameters and same-stack AWS::ECR::Repository refs.'
    );
  }

  const ecrHost = parseEcrRegistryHost(substituted);
  if (ecrHost) {
    return { kind: 'ecr', uri: substituted, account: ecrHost.accountId, region: ecrHost.region };
  }
  if (looksLikeEcrHostWithForeignSuffix(substituted)) {
    getLogger()
      .child('ecs-task-resolver')
      .debug(
        `Image '${substituted}' has an ECR host shape, but that host form and suffix are ` +
          `not an ECR registry endpoint for its region; treating it as a public image (no docker login).`
      );
  }

  return { kind: 'public', uri: substituted };
}

function imageResolutionContext(
  raw: unknown,
  resources: Record<string, TemplateResource>,
  context: EcsImageResolutionContext | undefined
): EcsImageResolutionContext | undefined {
  const own = ownImagePseudoParameters(raw, resources, 'run-task', context);
  if (own && context) return { ...context, pseudoParameters: own };
  // A record from the other side (mixed mode) must never build with the run's pseudo set: wrong
  // account.
  const ref = imageRepositoryReference(raw, resources, 'run-task', context?.stateResources);
  if (
    context &&
    ref &&
    context.stateResources &&
    Object.hasOwn(context.stateResources, ref.repoLogicalId) &&
    !imageRecordOnRunSide(ref.repoLogicalId, context.stateRealSideLogicalIds)
  ) {
    const { pseudoParameters: _otherSide, ...rest } = context;
    return rest;
  }
  return context;
}

function recordedRepositoryAttribute(
  logicalId: string,
  attr: string,
  context: EcsImageResolutionContext | undefined
): string | undefined {
  const record = context?.stateResources?.[logicalId];
  const cached = record?.attributes?.[attr];
  if (typeof cached === 'string' && cached.length > 0) return cached;
  const name = record?.physicalId;
  if (!name) return undefined;
  if (attr === 'RepositoryName') return name;
  const p = context?.pseudoParameters;
  if (!p?.accountId || !p.region) return undefined;
  if (attr === 'RepositoryUri' && p.urlSuffix) {
    return `${p.accountId}.dkr.ecr.${p.region}.${p.urlSuffix}/${name}`;
  }
  if (attr === 'Arn' && p.partition) {
    return `arn:${p.partition}:ecr:${p.region}:${p.accountId}:repository/${name}`;
  }
  return undefined;
}

function withRecordedSubAttributes(
  raw: unknown,
  resources: Record<string, TemplateResource>,
  context: EcsImageResolutionContext | undefined
): unknown {
  if (!raw || typeof raw !== 'object' || !context?.stateResources) return raw;
  if (Array.isArray(raw)) return raw.map((v) => withRecordedSubAttributes(v, resources, context));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === 'Fn::Sub' && typeof value === 'string') {
      out[key] = substituteRecordedRepositoryAttributes(value, resources, context);
    } else if (key === 'Fn::Sub' && Array.isArray(value) && typeof value[0] === 'string') {
      out[key] = [
        substituteRecordedRepositoryAttributes(value[0], resources, context),
        ...value.slice(1).map((v) => withRecordedSubAttributes(v, resources, context)),
      ];
    } else {
      out[key] = withRecordedSubAttributes(value, resources, context);
    }
  }
  return out;
}

function substituteRecordedRepositoryAttributes(
  substituted: string,
  resources: Record<string, TemplateResource>,
  context: EcsImageResolutionContext | undefined
): string {
  return substituted.replace(/\$\{([^}.]+)\.([^}]+)\}/g, (whole, lid: string, attr: string) =>
    resources[lid]?.Type === 'AWS::ECR::Repository'
      ? (recordedRepositoryAttribute(lid, attr, context) ?? whole)
      : whole
  );
}

function findUnresolvedEcrRepositoryRef(
  substituted: string,
  resources: Record<string, TemplateResource>
): string | undefined {
  const placeholderRegex = /\$\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = placeholderRegex.exec(substituted)) !== null) {
    const key = m[1]!;
    if (key.startsWith('AWS::')) continue;
    const dot = key.indexOf('.');
    const lid = dot === -1 ? key : key.slice(0, dot);
    if (resources[lid]?.Type === 'AWS::ECR::Repository') return lid;
  }
  return undefined;
}

function classifyResolvedImage(uri: string, cdkAssetContainerRepo?: string): ResolvedEcsImage {
  if (isCdkAssetImageUri(uri, cdkAssetContainerRepo)) {
    const hashMatch = /:([a-f0-9]{8,})$/.exec(uri);
    const out: ResolvedEcsImage = { kind: 'cdk-asset' };
    if (hashMatch) out.assetHash = hashMatch[1]!;
    return out;
  }
  const ecrHost = parseEcrRegistryHost(uri);
  if (ecrHost) {
    return { kind: 'ecr', uri, account: ecrHost.accountId, region: ecrHost.region };
  }
  return { kind: 'public', uri };
}

function sameStackEcrImage(
  containerName: string,
  taskLogicalId: string,
  repoLogicalId: string,
  context: EcsImageResolutionContext | undefined,
  via = ''
): ResolvedEcsImage {
  const noStateCause =
    'cdkd local run-task cannot resolve the repository URI without state — ' +
    'pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed), ';
  const records = context?.stateResources;
  const cause = !records
    ? context?.stateLoadFailureMessage
      ? `${formatSameStackRepoGap(context, repoLogicalId, 'cdkd local run-task')}. Otherwise `
      : noStateCause
    : !Object.hasOwn(records, repoLogicalId)
      ? `${formatSameStackRepoGap(context, repoLogicalId, 'cdkd local run-task')}. Otherwise `
      : 'The loaded stack state records the repository, but its URI could not be built: no account or ' +
        'region was resolved (check the AWS credentials and --region). Otherwise ';
  return {
    kind: 'same-stack-ecr',
    repoLogicalId,
    unresolvedReason:
      `Container '${containerName}' in task '${taskLogicalId}' references same-stack ECR repository '${repoLogicalId}'${via}. ` +
      cause +
      'build via ContainerImage.fromAsset, pin a public image, or pass --image-override to build it from a local Dockerfile.',
  };
}

function unresolvedImage(unresolvedReason: string): ResolvedEcsImage {
  return { kind: 'unresolved', unresolvedReason };
}

export function unresolvedImageReason(image: ResolvedEcsImage): string | undefined {
  return image.kind === 'same-stack-ecr' || image.kind === 'unresolved'
    ? image.unresolvedReason
    : undefined;
}

export function assertEcsTaskImagesResolvable(
  task: Pick<ResolvedEcsTask, 'containers'>,
  coveredContainers: ReadonlySet<string> | ReadonlyMap<string, unknown> = new Set()
): void {
  const reasons: string[] = [];
  for (const c of task.containers) {
    const reason = unresolvedImageReason(c.image);
    if (reason === undefined || coveredContainers.has(c.name)) continue;
    reasons.push(reason);
  }
  if (reasons.length > 0) throw new EcsTaskResolutionError(reasons.join('\n'));
}

function tryResolveImageGetAtt(
  raw: unknown,
  resources: Record<string, TemplateResource>,
  context: EcsImageResolutionContext | undefined,
  derive: boolean
): { kind: 'resolved'; uri: string } | { kind: 'needs-state'; repoLogicalId: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const arg = obj['Fn::GetAtt'];
  if (arg === undefined) return undefined;

  let logicalId: string | undefined;
  let attr: string | undefined;
  if (
    Array.isArray(arg) &&
    arg.length === 2 &&
    typeof arg[0] === 'string' &&
    typeof arg[1] === 'string'
  ) {
    logicalId = arg[0];
    attr = arg[1];
  } else if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot > 0 && dot < arg.length - 1) {
      logicalId = arg.slice(0, dot);
      attr = arg.slice(dot + 1);
    }
  }
  if (!logicalId || !attr) return undefined;

  const refResource = resources[logicalId];
  if (refResource?.Type !== 'AWS::ECR::Repository') return undefined;
  if (attr !== 'RepositoryUri' && attr !== 'Arn') return undefined;

  const cached = context?.stateResources?.[logicalId]?.attributes?.[attr];
  const recorded = derive
    ? recordedRepositoryAttribute(logicalId, attr, context)
    : typeof cached === 'string' && cached.length > 0
      ? cached
      : undefined;
  if (recorded !== undefined) return { kind: 'resolved', uri: recorded };
  if (attr === 'RepositoryUri') return { kind: 'needs-state', repoLogicalId: logicalId };
  return undefined;
}

export function extractImageString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sub = obj['Fn::Sub'];
    if (typeof sub === 'string' && sub.length > 0) return sub;
    if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];
    const join = obj['Fn::Join'];
    if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
      const sep = typeof join[0] === 'string' ? join[0] : '';
      const parts = (join[1] as unknown[])
        .map((p) => (typeof p === 'string' ? p : extractImageString(p)))
        .filter((p): p is string => p !== undefined);
      if (parts.length === (join[1] as unknown[]).length) return parts.join(sep);
    }
  }
  return undefined;
}
