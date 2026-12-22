import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';

export type ResolvedLambda = ResolvedZipLambda | ResolvedImageLambda;

interface ResolvedLambdaBase {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  /** Template order matters: on file collisions the last layer wins. */
  layers: ResolvedLambdaLayer[];
  ephemeralStorageMb?: number;
}

export type ResolvedLambdaLayer = ResolvedAssetLambdaLayer | ResolvedArnLambdaLayer;

export interface ResolvedAssetLambdaLayer {
  kind: 'asset';
  logicalId: string;
  assetPath: string;
}

export interface ResolvedArnLambdaLayer {
  kind: 'arn';
  logicalId: string;
  arn: string;
  region: string;
  accountId: string;
  name: string;
  version: string;
}

export interface ResolvedZipLambda extends ResolvedLambdaBase {
  kind: 'zip';
  runtime: string;
  handler: string;
  /**
   * null for inline Code.ZipFile; the command layer materializes it, keeping this module
   * side-effect-free.
   */
  codePath: string | null;
  inlineCode?: string;
  architecture: 'x86_64' | 'arm64';
}

export interface ResolvedImageLambda extends ResolvedLambdaBase {
  kind: 'image';
  /** May still contain `${AWS::*}` placeholders, substituted at the lookup site. */
  imageUri: string;
  imageConfig: {
    command?: string[];
    entryPoint?: string[];
    workingDirectory?: string;
  };
  architecture: 'x86_64' | 'arm64';
}

export class LocalInvokeResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalInvokeResolutionError';
    Object.setPrototypeOf(this, LocalInvokeResolutionError.prototype);
  }
}
