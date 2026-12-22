import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import { derivePseudoParametersFromRegion, tryResolveImageFnJoin } from '../intrinsic-image.js';
import {
  LocalInvokeResolutionError,
  type ResolvedImageLambda,
  type ResolvedLambda,
} from './types.js';
import { resolveAssetCodePath } from './asset-code.js';
import { resolveLambdaLayers } from './layers.js';

export function extractLambdaProperties(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  resources: Record<string, TemplateResource>
): ResolvedLambda {
  const props = resource.Properties ?? {};
  const memoryMb = typeof props['MemorySize'] === 'number' ? props['MemorySize'] : 128;
  const timeoutSec = typeof props['Timeout'] === 'number' ? props['Timeout'] : 3;
  const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);

  const code = (props['Code'] ?? {}) as Record<string, unknown>;
  const imageUri = extractImageUri(
    code['ImageUri'],
    logicalId,
    stack.stackName,
    resources,
    stack.region
  );

  if (imageUri !== undefined) {
    return extractImageLambdaProperties({
      stack,
      logicalId,
      resource,
      memoryMb,
      timeoutSec,
      props,
      imageUri,
      ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    });
  }

  const runtime = typeof props['Runtime'] === 'string' ? props['Runtime'] : '';
  const handler = typeof props['Handler'] === 'string' ? props['Handler'] : '';

  if (!runtime) {
    throw new LocalInvokeResolutionError(
      `Lambda '${logicalId}' has no Runtime property and no Code.ImageUri. ` +
        'cdkd cannot tell if this is a ZIP or a container Lambda.'
    );
  }
  if (!handler) {
    throw new LocalInvokeResolutionError(`Lambda '${logicalId}' has no Handler property.`);
  }

  const inlineCode = typeof code['ZipFile'] === 'string' ? code['ZipFile'] : undefined;

  let codePath: string | null = null;
  if (!inlineCode) {
    codePath = resolveAssetCodePath(stack, logicalId, resource);
  }

  const layers = resolveLambdaLayers(stack, logicalId, props);

  const architecture = extractArchitecture(props, logicalId);

  return {
    kind: 'zip',
    stack,
    logicalId,
    resource,
    runtime,
    handler,
    memoryMb,
    timeoutSec,
    architecture,
    codePath,
    layers,
    ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    ...(inlineCode !== undefined && { inlineCode }),
  };
}

/** Values below AWS's 512 MiB minimum are accepted on purpose, so local tests can use a tiny /tmp. */
export function extractEphemeralStorageMb(
  props: Record<string, unknown>,
  logicalId: string
): number | undefined {
  const raw = props['EphemeralStorage'];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const size = (raw as Record<string, unknown>)['Size'];
  if (typeof size !== 'number') {
    void logicalId;
    return undefined;
  }
  if (!Number.isFinite(size) || size < 1) return undefined;
  if (size > 10240) {
    throw new LocalInvokeResolutionError(
      `Lambda '${logicalId}' has Properties.EphemeralStorage.Size = ${size} MiB, ` +
        'which exceeds the AWS limit of 10240 MiB. AWS would reject the function at deploy time; ' +
        'cap the value to <= 10240 (10 GiB) and retry.'
    );
  }
  return Math.floor(size);
}

function extractImageUri(
  value: unknown,
  logicalId: string,
  stackName: string,
  resources: Record<string, TemplateResource>,
  region: string | undefined
): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const sub = obj['Fn::Sub'];
    if (typeof sub === 'string' && sub.length > 0) return sub;
    if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];

    if ('Fn::Join' in obj) {
      const pseudoParameters = derivePseudoParametersFromRegion(region);
      const joinResolved = tryResolveImageFnJoin(
        value,
        resources,
        pseudoParameters ? { pseudoParameters } : undefined
      );
      if (joinResolved.kind === 'resolved') return joinResolved.uri;
      if (joinResolved.kind === 'needs-state') {
        throw new LocalInvokeResolutionError(
          `Lambda '${logicalId}' in ${stackName} references same-stack ECR repository '${joinResolved.repoLogicalId}' via Fn::Join. ` +
            'cdkd local invoke cannot resolve the repository URI without state — ' +
            'deploy the stack first (so cdkd records the repository physical id), ' +
            'rebuild via lambda.DockerImageCode.fromImageAsset, or pin a public image.'
        );
      }
      if (joinResolved.kind === 'unsupported-join') {
        throw new LocalInvokeResolutionError(
          `Lambda '${logicalId}' in ${stackName} has an unsupported Fn::Join Code.ImageUri shape: ${joinResolved.reason}. ` +
            'cdkd local invoke recognizes the canonical CDK 2.x lambda.DockerImageCode.fromEcr Fn::Join shape ' +
            '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
        );
      }
      const accountIdHint = pseudoParameters
        ? ' (likely ${AWS::AccountId}, which cdkd cannot derive without --from-state or STS)'
        : ` (cdkd could not derive AWS pseudo parameters because stack.region was undefined)`;
      throw new LocalInvokeResolutionError(
        `Lambda '${logicalId}' in ${stackName} has an Fn::Join Code.ImageUri that cdkd local invoke cannot resolve${accountIdHint}. ` +
          'Workarounds: deploy first and run with --from-state, or pin a fully-literal public image URI.'
      );
    }
  }
  return undefined;
}

function extractArchitecture(
  props: Record<string, unknown>,
  logicalId: string
): 'x86_64' | 'arm64' {
  const arches = props['Architectures'];
  if (Array.isArray(arches) && arches.length > 0) {
    const first: unknown = arches[0];
    if (first === 'arm64') return 'arm64';
    if (first === 'x86_64') return 'x86_64';
    throw new LocalInvokeResolutionError(
      `Lambda '${logicalId}' has unsupported Architectures value '${String(first)}'. ` +
        'cdkd local invoke supports x86_64 and arm64.'
    );
  }
  return 'x86_64';
}

function extractImageLambdaProperties(args: {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  ephemeralStorageMb?: number;
  props: Record<string, unknown>;
  imageUri: string;
}): ResolvedImageLambda {
  const { stack, logicalId, resource, memoryMb, timeoutSec, ephemeralStorageMb, props, imageUri } =
    args;

  const rawImageConfig = (props['ImageConfig'] ?? {}) as Record<string, unknown>;
  const imageConfig: ResolvedImageLambda['imageConfig'] = {};
  if (Array.isArray(rawImageConfig['Command'])) {
    imageConfig.command = rawImageConfig['Command'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (Array.isArray(rawImageConfig['EntryPoint'])) {
    imageConfig.entryPoint = rawImageConfig['EntryPoint'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (typeof rawImageConfig['WorkingDirectory'] === 'string') {
    imageConfig.workingDirectory = rawImageConfig['WorkingDirectory'];
  }

  const architecture = extractArchitecture(props, logicalId);

  // AWS does not apply Layers to container-image Lambdas, so any are ignored.
  return {
    kind: 'image',
    stack,
    logicalId,
    resource,
    memoryMb,
    timeoutSec,
    imageUri,
    imageConfig,
    architecture,
    layers: [],
    ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
  };
}
