import type { PipesPipeProvider } from '../pipes-provider.js';
import {
  RESOURCE_NOT_FOUND,
  type ResourceIdentityVerdict,
  type ResourceNotFound,
} from '../../../types/resource.js';
import { IDENTITY_STATES, PIPE_TYPE, isPipeName, pipeIdentityToken } from './shared.js';

export async function isSameResource(
  this: PipesPipeProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== PIPE_TYPE) return 'unknown';
  if (!isPipeName(journaledPhysicalId) || !isPipeName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordPipe = await this.describeIfExists(record.physicalId);
  if (recordPipe === undefined) return 'unknown';
  const recordArn = recordPipe.Arn;
  if (typeof recordArn !== 'string' || recordArn === '') return 'unknown';
  const journaledPipe = await this.describeIfExists(journaledPhysicalId);
  if (journaledPipe === undefined) return 'different';
  const journaledArn = journaledPipe.Arn;
  if (typeof journaledArn !== 'string' || journaledArn === '') return 'unknown';
  return journaledArn === recordArn ? 'same' : 'different';
}

export async function resourceIdentity(
  this: PipesPipeProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== PIPE_TYPE || !isPipeName(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const pipe = await this.describeIfExists(physicalId);
  if (pipe === undefined) return RESOURCE_NOT_FOUND;
  if (pipe.Name !== physicalId) return undefined;
  if (pipe.CurrentState === undefined || !IDENTITY_STATES.has(pipe.CurrentState)) {
    return undefined;
  }
  return pipeIdentityToken(physicalId, pipe.Arn, pipe.CreationTime);
}
