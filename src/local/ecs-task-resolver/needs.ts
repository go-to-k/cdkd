import { containsCrossStackIntrinsic } from 'cdk-local/internal';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import { CDK_ASSET_IMAGE_REPO_RE, extractEcrRepoComponent, extractImageString } from './image.js';
import { sameStackRoleLogicalId } from './role-arn.js';
import type { EcsImageResolutionNeeds } from './types.js';
import { imageIntrinsicRoot, mentionsAccountId } from '../image-intrinsic-walk.js';
import { imageRepositoryReference } from '../image-repo-pseudo.js';

export function detectEcsImageResolutionNeeds(
  stack: StackInfo,
  /** The task being run: only its needs count when it names one (go-to-k/cdkd#8440). */
  onlyTask?: string
): EcsImageResolutionNeeds {
  const resources = stack.template.Resources ?? {};
  const only =
    onlyTask !== undefined && resources[onlyTask]?.Type === 'AWS::ECS::TaskDefinition'
      ? onlyTask
      : undefined;
  let needsPseudoParameters = false;
  let needsAccountId = false;
  let needsStateResources = false;
  let needsEnvOrSecretSubstitution = false;
  let needsCrossStackResolver = false;
  let needsAssetRepoMarker = false;
  let needsTaskRoleState = false;

  for (const [lid, res] of Object.entries(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition' || (only !== undefined && lid !== only)) continue;
    const props = res.Properties ?? {};
    const containers = Array.isArray(props['ContainerDefinitions'])
      ? props['ContainerDefinitions']
      : [];
    for (const c of containers) {
      if (!c || typeof c !== 'object') continue;
      const co = c as Record<string, unknown>;
      const image = co['Image'];
      const need = inspectImageForSubstitutions(image, resources);
      if (need.pseudo) needsPseudoParameters = true;
      if (need.account) needsAccountId = true;
      if (need.state) needsStateResources = true;
      // Issue #1025: an ECR-hosted image whose repo component is not one
      // of the conventional container-assets shapes may still be a cdkd
      // asset image published to a custom-named repo (`cdkd bootstrap
      // --container-repo`). Only the region's bootstrap marker can tell,
      // so flag it for the CLI's lazy marker read. Known asymmetry: only
      // flat-extractable images are inspected, so a stack whose ONLY
      // candidate images are `Fn::GetAtt` / `Fn::Join` shapes never
      // triggers the marker read even though `classifyResolvedImage`
      // would consume the name — acceptable because those shapes resolve
      // via state-recorded USER repos, not the cdkd asset repo (design
      // 1002 §7.1: synth output stays unrewritten).
      const flat = extractImageString(image);
      if (
        flat !== undefined &&
        extractEcrRepoComponent(flat) !== undefined &&
        !CDK_ASSET_IMAGE_REPO_RE.test(flat)
      ) {
        needsAssetRepoMarker = true;
      }
      if (containerHasIntrinsicEnvOrSecret(co)) needsEnvOrSecretSubstitution = true;
      // An intrinsic argv element resolves against state too (go-to-k/cdkd#6271).
      const argv = containerArgvElements(co);
      if (argv.some((v) => v !== null && typeof v === 'object')) {
        needsEnvOrSecretSubstitution = true;
      }
      if (argv.some(isCrossStackIntrinsic)) {
        needsEnvOrSecretSubstitution = true;
        needsCrossStackResolver = true;
      }
      if (containerHasCrossStackEnvOrSecret(co)) {
        needsEnvOrSecretSubstitution = true;
        needsCrossStackResolver = true;
      }
    }
    // Volumes[].Host.SourcePath as a CFn intrinsic (Gap 6 of #286).
    const rawVolumes = props['Volumes'];
    if (Array.isArray(rawVolumes)) {
      for (const v of rawVolumes) {
        if (volumeHasIntrinsicSourcePath(v)) {
          needsEnvOrSecretSubstitution = true;
          break;
        }
      }
    }
    // A same-stack role's deployed name is only in the state record
    // (go-to-k/cdkd#6189). Its own flag: the CLI loads state for it only on
    // the bare `--assume-task-role` path, the one reader of the task role.
    if (sameStackRoleLogicalId(props['TaskRoleArn'], resources) !== undefined) {
      needsTaskRoleState = true;
    }
    // TaskRoleArn / ExecutionRoleArn as a Fn::Sub / Fn::Join intrinsic
    // (Gap 5 of #286).
    if (
      isFnJoinOrSubIntrinsic(props['TaskRoleArn']) ||
      isFnJoinOrSubIntrinsic(props['ExecutionRoleArn'])
    ) {
      needsEnvOrSecretSubstitution = true;
    }
  }
  return {
    needsPseudoParameters,
    needsAccountId,
    needsStateResources,
    needsEnvOrSecretSubstitution,
    needsCrossStackResolver,
    needsAssetRepoMarker,
    needsTaskRoleState,
  };
}

/**
 * Returns true when any `Environment[].Value` or `Secrets[].ValueFrom`
 * carries an `Fn::ImportValue` / `Fn::GetStackOutput` intrinsic, at any depth.
 * Issue #454 — gates cross-stack resolver construction so literal +
 * same-stack-intrinsic env / secret maps don't pay the extra cost.
 */
function containerHasCrossStackEnvOrSecret(c: Record<string, unknown>): boolean {
  const env = c['Environment'];
  if (Array.isArray(env)) {
    for (const entry of env) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['Value'];
      if (isCrossStackIntrinsic(v)) return true;
    }
  }
  const secrets = c['Secrets'];
  if (Array.isArray(secrets)) {
    for (const entry of secrets) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['ValueFrom'];
      if (isCrossStackIntrinsic(v)) return true;
    }
  }
  return false;
}

/**
 * Every element of a container's `Command` / `EntryPoint` /
 * `HealthCheck.Command` (go-to-k/cdkd#6271).
 */
function containerArgvElements(c: Record<string, unknown>): unknown[] {
  const health = c['HealthCheck'];
  const lists = [
    c['Command'],
    c['EntryPoint'],
    health && typeof health === 'object'
      ? (health as Record<string, unknown>)['Command']
      : undefined,
  ];
  return lists.flatMap((l) => (Array.isArray(l) ? (l as unknown[]) : []));
}

/**
 * Whether `value` carries an `Fn::ImportValue` / `Fn::GetStackOutput` at ANY
 * depth — top level, or nested inside `Fn::Join` / `Fn::Sub` / `Fn::Select`
 * (the shape CDK synthesizes for `s3://${otherStack.bucket.bucketName}`).
 * cdk-local's `substituteAgainstStateAsync` resolves the nested ones
 * (go-to-k/cdk-local#965), so every gate deciding whether a value goes to the
 * cross-stack resolver uses the same deep check (go-to-k/cdkd#6270).
 */
export function isCrossStackIntrinsic(value: unknown): boolean {
  return containsCrossStackIntrinsic(value);
}

/**
 * Detect whether a Volume entry has an intrinsic-valued `Host.SourcePath`.
 * Used by `detectEcsImageResolutionNeeds` (Gap 6 of #286) to trigger
 * state-load + pseudo-parameter resolution under `--from-state` when the
 * SourcePath is built via `cdk.Fn.sub(...)` / `cdk.Fn.join(...)`.
 */
function volumeHasIntrinsicSourcePath(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const host = (v as Record<string, unknown>)['Host'];
  if (!host || typeof host !== 'object') return false;
  const sp = (host as Record<string, unknown>)['SourcePath'];
  if (sp === undefined || sp === null) return false;
  if (typeof sp === 'string') return false;
  return typeof sp === 'object';
}

/**
 * Detect whether a value is an `Fn::Sub` / `Fn::Join` intrinsic. Used by
 * `detectEcsImageResolutionNeeds` to flag role-ARN intrinsic shapes
 * (Gap 5 of #286) that need `--from-state` + pseudo-parameter
 * substitution. `Ref` / `Fn::GetAtt` shapes are `needsTaskRoleState`'s
 * (go-to-k/cdkd#6189) and are intentionally excluded here.
 */
function isFnJoinOrSubIntrinsic(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return 'Fn::Join' in obj || 'Fn::Sub' in obj;
}

/**
 * Returns true when any `Environment[].Value` or `Secrets[].ValueFrom`
 * is an intrinsic (non-literal). Used to gate `--from-state` state
 * loading at the CLI layer — issue #291.
 */
function containerHasIntrinsicEnvOrSecret(c: Record<string, unknown>): boolean {
  const env = c['Environment'];
  if (Array.isArray(env)) {
    for (const entry of env) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['Value'];
      if (
        v !== undefined &&
        typeof v !== 'string' &&
        typeof v !== 'number' &&
        typeof v !== 'boolean'
      ) {
        return true;
      }
    }
  }
  const secrets = c['Secrets'];
  if (Array.isArray(secrets)) {
    for (const entry of secrets) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['ValueFrom'];
      if (v !== undefined && typeof v !== 'string') return true;
    }
  }
  return false;
}

function inspectImageForSubstitutions(
  image: unknown,
  resources: Record<string, TemplateResource>
): { pseudo: boolean; account: boolean; state: boolean } {
  const none = { pseudo: false, account: false, state: false };
  // The one intrinsic the resolver reads the image as, whatever its other
  // keys: `Fn::GetAtt`, `Fn::Join` or `Fn::Sub` (`imageIntrinsicRoot`).
  const root = imageIntrinsicRoot(image, 'run-task', resources);
  if (root === undefined) return none;
  // The repository the image SELECTS: the same answer `image-repo-pseudo.ts`
  // builds its pseudo parameters from (go-to-k/cdkd#8440).
  const selected = imageRepositoryReference(image, resources, 'run-task') !== undefined;
  const isRepo = (lid: string) => resources[lid]?.Type === 'AWS::ECR::Repository';
  // The STATE need mirrors the image resolver (over-asking it refuses runs):
  // the selected repository, or a `Ref` / `Fn::GetAtt` object in ANY Join
  // arm, which cdk-local's Join walk refuses without a state record
  // (`findEcrRepositoryRefInTree`).
  const state = selected || ('Fn::Join' in root && holdsRepositoryObjectRef(root, isRepo));
  // The pseudo and account needs over-approximate (go-to-k/cdkd#8440): a
  // missing value breaks the image, an extra read only costs time. Any
  // `AWS::*` pseudo parameter named anywhere needs the run's pseudo
  // parameters (free, no AWS call); `AWS::AccountId` named anywhere asks STS
  // (`mentionsAccountId`). A SELECTED repository builds with its own
  // (`image-repo-pseudo.ts`), never the run's.
  if (selected) return { pseudo: false, account: false, state };
  const account = mentionsAccountId(root);
  return { pseudo: account || mentionsPseudoParameter(root), account, state };
}

/** Whether `node` names any `AWS::*` pseudo parameter anywhere (a `Ref` or a `${AWS::...}`). */
function mentionsPseudoParameter(node: unknown): boolean {
  if (typeof node === 'string') return node.includes('${AWS::');
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(mentionsPseudoParameter);
  return Object.entries(node as Record<string, unknown>).some(
    ([key, value]) =>
      (key === 'Ref' && typeof value === 'string' && value.startsWith('AWS::')) ||
      mentionsPseudoParameter(value)
  );
}

/** Whether any `Ref` / `Fn::GetAtt` OBJECT under `node` names a repository, in every arm. */
function holdsRepositoryObjectRef(node: unknown, isRepo: (lid: string) => boolean): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => holdsRepositoryObjectRef(n, isRepo));
  const o = node as Record<string, unknown>;
  if (typeof o['Ref'] === 'string') return isRepo(o['Ref']);
  const getAtt = o['Fn::GetAtt'];
  if (getAtt !== undefined) {
    const lid = Array.isArray(getAtt)
      ? getAtt[0]
      : typeof getAtt === 'string'
        ? getAtt.split('.')[0]
        : undefined;
    return typeof lid === 'string' && isRepo(lid);
  }
  return Object.values(o).some((v) => holdsRepositoryObjectRef(v, isRepo));
}
