import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../types/resource.js';
import {
  derivePseudoParametersFromRegion,
  tryResolveImageFnJoin,
} from '../../../local/intrinsic-image.js';
import {
  assetPathDirs,
  extractEphemeralStorageMb,
  resolveAssetCodeDirectory,
  resolveLambdaLayers,
  type ResolvedLambdaLayer,
} from '../../../local/lambda-resolver.js';
import { describeStack } from '../../stack-matcher.js';
import { displayIdent } from '../../../utils/display-safe.js';
import {
  stacksDeclaring,
  LAMBDA_FUNCTION_TYPE,
  renderServeOneStackAdvice,
} from './served-lambdas.js';

type ResolvedStartApiLambda = ResolvedStartApiZipLambda | ResolvedStartApiImageLambda;

interface ResolvedStartApiLambdaBase {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  layers: ResolvedLambdaLayer[];
  ephemeralStorageMb?: number;
}

interface ResolvedStartApiZipLambda extends ResolvedStartApiLambdaBase {
  kind: 'zip';
  runtime: string;
  handler: string;
  codePath: string | null;
  inlineCode?: string;
  architecture: 'x86_64' | 'arm64';
}

export interface ResolvedStartApiImageLambda extends ResolvedStartApiLambdaBase {
  kind: 'image';
  /** May still contain `${AWS::*}` pseudo parameters, which are substituted at the lookup site. */
  imageUri: string;
  imageConfig: {
    command?: string[];
    entryPoint?: string[];
    workingDirectory?: string;
  };
  architecture: 'x86_64' | 'arm64';
}

export function resolveLambdaByLogicalId(
  logicalId: string,
  stacks: StackInfo[]
): ResolvedStartApiLambda {
  const owners = stacksDeclaring(logicalId, stacks, LAMBDA_FUNCTION_TYPE);
  if (owners.length > 1) {
    // cdkd-raw-beside-safe: a count, `describeStack` and
    // `renderServeOneStackAdvice`, each sanitized as in
    // `assertServedLogicalIdsUnambiguous`.
    throw new Error(
      `Lambda ${displayIdent(logicalId)} is declared by ${owners.length} stacks ` +
        `(${owners.map(describeStack).join(', ')}). ${renderServeOneStackAdvice(owners)}`
    );
  }
  for (const stack of owners) {
    const resource = stack.template.Resources![logicalId]!;
    const props = resource.Properties ?? {};
    const memoryMb = typeof props['MemorySize'] === 'number' ? props['MemorySize'] : 128;
    const timeoutSec = typeof props['Timeout'] === 'number' ? props['Timeout'] : 3;

    const code = (props['Code'] ?? {}) as Record<string, unknown>;
    const imageUri = extractImageUri(
      code['ImageUri'],
      logicalId,
      stack.stackName,
      stack.template.Resources ?? {},
      stack.region
    );
    if (imageUri !== undefined) {
      return resolveImageLambda({
        stack,
        logicalId,
        resource,
        props,
        memoryMb,
        timeoutSec,
        imageUri,
      });
    }

    const runtime = typeof props['Runtime'] === 'string' ? props['Runtime'] : '';
    const handler = typeof props['Handler'] === 'string' ? props['Handler'] : '';
    if (!runtime) {
      throw new Error(
        `Lambda '${logicalId}' has no Runtime property and no Code.ImageUri. ` +
          'cdkd local start-api cannot tell if this is a ZIP or a container Lambda.'
      );
    }
    if (!handler) {
      throw new Error(`Lambda '${logicalId}' has no Handler property.`);
    }
    const inlineCode = typeof code['ZipFile'] === 'string' ? code['ZipFile'] : undefined;
    let codePath: string | null = null;
    if (!inlineCode) {
      codePath = resolveAssetCodePath(stack, logicalId, resource);
    }
    const layers = resolveLambdaLayers(stack, logicalId, props);
    const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);
    const architecture = extractStartApiArchitecture(props, logicalId);
    return {
      kind: 'zip',
      stack,
      logicalId,
      resource,
      runtime,
      handler,
      memoryMb,
      timeoutSec,
      codePath,
      layers,
      architecture,
      ...(inlineCode !== undefined && { inlineCode }),
      ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    };
  }
  throw new Error(
    `No AWS::Lambda::Function resource named '${logicalId}' found in target stacks. This is likely a synthesis bug — the route-discovery phase resolved a route to this logical ID.`
  );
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
        throw new Error(
          `Lambda '${logicalId}' in ${stackName} references same-stack ECR repository '${joinResolved.repoLogicalId}' via Fn::Join. ` +
            'cdkd local start-api cannot resolve the repository URI without state — ' +
            'deploy the stack first (so cdkd records the repository physical id), ' +
            'rebuild via lambda.DockerImageCode.fromImageAsset, or pin a public image.'
        );
      }
      if (joinResolved.kind === 'unsupported-join') {
        throw new Error(
          `Lambda '${logicalId}' in ${stackName} has an unsupported Fn::Join Code.ImageUri shape: ${joinResolved.reason}. ` +
            'cdkd local start-api recognizes the canonical CDK 2.x lambda.DockerImageCode.fromEcr Fn::Join shape ' +
            '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
        );
      }
      const accountIdHint = pseudoParameters
        ? ' (likely ${AWS::AccountId}, which cdkd cannot derive without --from-state or STS)'
        : ` (cdkd could not derive AWS pseudo parameters because stack.region was undefined)`;
      throw new Error(
        `Lambda '${logicalId}' in ${stackName} has an Fn::Join Code.ImageUri that cdkd local start-api cannot resolve${accountIdHint}. ` +
          'Workarounds: deploy first and run with --from-state, or pin a fully-literal public image URI.'
      );
    }
  }
  return undefined;
}

function extractStartApiArchitecture(
  props: Record<string, unknown>,
  logicalId: string
): 'x86_64' | 'arm64' {
  const arches = props['Architectures'];
  if (Array.isArray(arches) && arches.length > 0) {
    const first: unknown = arches[0];
    if (first === 'arm64') return 'arm64';
    if (first === 'x86_64') return 'x86_64';
    throw new Error(
      `Lambda '${logicalId}' has unsupported Architectures value '${String(first)}'. ` +
        'cdkd local start-api supports x86_64 and arm64.'
    );
  }
  return 'x86_64';
}

function resolveImageLambda(args: {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  props: Record<string, unknown>;
  memoryMb: number;
  timeoutSec: number;
  imageUri: string;
}): ResolvedStartApiImageLambda {
  const { stack, logicalId, resource, props, memoryMb, timeoutSec, imageUri } = args;

  const rawImageConfig = (props['ImageConfig'] ?? {}) as Record<string, unknown>;
  const imageConfig: ResolvedStartApiImageLambda['imageConfig'] = {};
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

  const architecture = extractStartApiArchitecture(props, logicalId);

  const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);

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

/**
 * The containment bound is the app outdir, not `manifestDir`: a Stage's `../asset.<hash>` is
 * legitimate.
 */
function resolveAssetCodePath(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource
): string {
  const meta = resource.Metadata;
  const assetPath = meta?.['aws:asset:path'];
  if (typeof assetPath !== 'string' || assetPath.length === 0) {
    throw new Error(
      `Lambda ${displayIdent(logicalId)} has no Metadata['aws:asset:path']. cdkd local start-api needs this hint to find the local asset directory. Re-synthesize the app and retry.`
    );
  }
  const { manifestDir, assetOutdir } = assetPathDirs(stack);
  return resolveAssetCodeDirectory({
    manifestDir,
    assetPath,
    wrapError: (message) => new Error(message),
    assetOutdir,
    logicalId,
  });
}
