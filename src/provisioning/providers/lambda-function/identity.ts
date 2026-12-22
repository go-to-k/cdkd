import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import { GetFunctionCommand, ResourceNotFoundException } from '@aws-sdk/client-lambda';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isFunctionName, functionIdentityToken } from './shared.js';
import { functionAttributes } from './attributes.js';

/**
 * Equal names are `same` without a read; otherwise the verdict needs AWS's answer. A read failure
 * other than not-found throws (caller treats as `unknown`).
 */
export async function isSameResource(
  this: LambdaFunctionProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::Lambda::Function') return 'unknown';
  if (!isFunctionName(journaledPhysicalId) || !isFunctionName(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.lambdaClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordFn = await this.readFunctionIfExists(record.physicalId);
  if (recordFn === undefined) return 'unknown';
  const journaledFn = await this.readFunctionIfExists(journaledPhysicalId);
  if (journaledFn === undefined) return 'different';
  return journaledFn.arn === recordFn.arn ? 'same' : 'different';
}

export async function resourceIdentity(
  this: LambdaFunctionProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Lambda::Function' || !isFunctionName(physicalId)) {
    return undefined;
  }
  const clientRegion = await this.lambdaClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readFunctionIfExists(physicalId);
  if (live === undefined) return RESOURCE_NOT_FOUND;
  return functionIdentityToken(live.arn, live.lastModified);
}

/**
 * "Could not read" must never read as "gone": only ResourceNotFoundException returns undefined;
 * everything else throws.
 */
export async function readFunctionIfExists(
  this: LambdaFunctionProvider,
  functionName: string
): Promise<{ arn: string; lastModified: string | undefined } | undefined> {
  let response;
  try {
    response = await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: functionName }));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
  if (response.Configuration?.FunctionName !== functionName) {
    throw new Error('GetFunction answered for another function than the one asked for');
  }
  const arn = response.Configuration.FunctionArn;
  if (typeof arn !== 'string' || arn === '') {
    throw new Error('GetFunction returned no FunctionArn');
  }
  return { arn, lastModified: response.Configuration.LastModified };
}

export async function getAttribute(
  this: LambdaFunctionProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (
    attributeName !== 'Arn' &&
    attributeName !== 'SnapStartResponse.ApplyOn' &&
    attributeName !== 'SnapStartResponse.OptimizationStatus'
  ) {
    return undefined;
  }
  try {
    const resp = await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: physicalId }));
    switch (attributeName) {
      case 'Arn':
        return resp.Configuration?.FunctionArn;
      case 'SnapStartResponse.ApplyOn':
        return resp.Configuration?.SnapStart?.ApplyOn;
      case 'SnapStartResponse.OptimizationStatus':
        return resp.Configuration?.SnapStart?.OptimizationStatus;
      default:
        return undefined;
    }
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return undefined;
    throw err;
  }
}

export async function importImpl(
  this: LambdaFunctionProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'FunctionName');
  if (explicit) {
    try {
      const resp = await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: explicit }));
      return { physicalId: explicit, attributes: functionAttributes(resp.Configuration) };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so that tag never exists on a real
  // resource.
  return null;
}
