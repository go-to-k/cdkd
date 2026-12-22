import { containsCrossStackIntrinsic } from 'cdk-local/internal';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import { CDK_ASSET_IMAGE_REPO_RE, extractEcrRepoComponent, extractImageString } from './image.js';
import { sameStackRoleLogicalId } from './role-arn.js';
import type { EcsImageResolutionNeeds } from './types.js';
import {
  holdsRepositoryObjectRef,
  imageIntrinsicRoot,
  isRecognizedImage,
  mentionsAccountId,
} from '../image-intrinsic-walk.js';
import { imageRepositoryReference } from '../image-repo-pseudo.js';
import { legacyImageNeeds } from './legacy-image-needs.js';

export function detectEcsImageResolutionNeeds(
  stack: StackInfo,
  onlyTask?: string
): EcsImageResolutionNeeds {
  const resources = stack.template.Resources ?? {};
  const only =
    onlyTask !== undefined && resources[onlyTask]?.Type === 'AWS::ECS::TaskDefinition'
      ? onlyTask
      : undefined;
  // Unless every image is a recognized form, the whole result must use legacy needs over every
  // task.
  const legacy = !taskImages(resources).every(isRecognizedImage);
  return scanNeeds(resources, legacy ? undefined : only, legacy);
}

export function legacyStackNeedsPseudoParameters(stack: StackInfo): boolean {
  return scanNeeds(stack.template.Resources ?? {}, undefined, true).needsPseudoParameters;
}

function taskImages(resources: Record<string, TemplateResource>): unknown[] {
  const images: unknown[] = [];
  for (const res of Object.values(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition') continue;
    const defs = res.Properties?.['ContainerDefinitions'];
    if (!Array.isArray(defs)) continue;
    for (const c of defs) {
      if (c && typeof c === 'object') images.push((c as Record<string, unknown>)['Image']);
    }
  }
  return images;
}

/**
 * `only` scopes just the image needs; everything else must cover every task (the marker read
 * classifies images).
 */
function scanNeeds(
  resources: Record<string, TemplateResource>,
  only: string | undefined,
  legacy: boolean
): EcsImageResolutionNeeds {
  let needsPseudoParameters = false;
  let needsAccountId = false;
  let needsStateResources = false;
  let needsEnvOrSecretSubstitution = false;
  let needsCrossStackResolver = false;
  let needsAssetRepoMarker = false;
  let needsTaskRoleState = false;

  for (const [lid, res] of Object.entries(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition') continue;
    const imagesCount = only === undefined || lid === only;
    const props = res.Properties ?? {};
    const containers = Array.isArray(props['ContainerDefinitions'])
      ? props['ContainerDefinitions']
      : [];
    for (const c of containers) {
      if (!c || typeof c !== 'object') continue;
      const co = c as Record<string, unknown>;
      const image = co['Image'];
      const need = !imagesCount
        ? { pseudo: false, account: false, state: false }
        : legacy
          ? { ...legacyImageNeeds(image, resources), account: false }
          : inspectImageForSubstitutions(image, resources);
      if (need.pseudo) needsPseudoParameters = true;
      if (need.account) needsAccountId = true;
      if (need.state) needsStateResources = true;
      const flat = extractImageString(image);
      if (
        flat !== undefined &&
        extractEcrRepoComponent(flat) !== undefined &&
        !CDK_ASSET_IMAGE_REPO_RE.test(flat)
      ) {
        needsAssetRepoMarker = true;
      }
      if (containerHasIntrinsicEnvOrSecret(co)) needsEnvOrSecretSubstitution = true;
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
    const rawVolumes = props['Volumes'];
    if (Array.isArray(rawVolumes)) {
      for (const v of rawVolumes) {
        if (volumeHasIntrinsicSourcePath(v)) {
          needsEnvOrSecretSubstitution = true;
          break;
        }
      }
    }
    if (sameStackRoleLogicalId(props['TaskRoleArn'], resources) !== undefined) {
      needsTaskRoleState = true;
    }
    if (
      isFnJoinOrSubIntrinsic(props['TaskRoleArn']) ||
      isFnJoinOrSubIntrinsic(props['ExecutionRoleArn'])
    ) {
      needsEnvOrSecretSubstitution = true;
    }
  }
  if (legacy && needsPseudoParameters) needsAccountId = true;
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

export function isCrossStackIntrinsic(value: unknown): boolean {
  return containsCrossStackIntrinsic(value);
}

function volumeHasIntrinsicSourcePath(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const host = (v as Record<string, unknown>)['Host'];
  if (!host || typeof host !== 'object') return false;
  const sp = (host as Record<string, unknown>)['SourcePath'];
  if (sp === undefined || sp === null) return false;
  if (typeof sp === 'string') return false;
  return typeof sp === 'object';
}

function isFnJoinOrSubIntrinsic(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return 'Fn::Join' in obj || 'Fn::Sub' in obj;
}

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
  const root = imageIntrinsicRoot(image, 'run-task');
  if (root === undefined) return none;
  const selected = imageRepositoryReference(image, resources, 'run-task') !== undefined;
  // State need must mirror the image resolver; over-asking refuses runs.
  const state = selected || ('Fn::Join' in root && holdsRepositoryObjectRef(root, resources));
  // A selected repository uses its own pseudo set, not the run's. Otherwise over-approximate the
  // pseudo and account needs: a missing value breaks the image.
  if (selected) return { pseudo: false, account: false, state };
  const account = mentionsAccountId(root);
  return { pseudo: account || mentionsPseudoParameter(root), account, state };
}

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
