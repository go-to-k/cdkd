import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import {
  detachStackStages,
  stageReferenceRefusal,
  stageReferenceRemedy,
  type StageReferent,
} from '../providers/apigateway/stage-referent-detach.js';
import { CloudControlOperationFailedError } from './shared.js';

function referentOf(resourceType: string, physicalId: string): StageReferent | undefined {
  if (resourceType === 'AWS::ApiGateway::ClientCertificate') {
    return { kind: 'certificate', id: physicalId };
  }
  if (resourceType !== 'AWS::ApiGateway::DocumentationVersion') return undefined;
  const bar = physicalId.lastIndexOf('|');
  if (bar <= 0) return undefined;
  return {
    kind: 'documentation',
    id: physicalId.slice(0, bar),
    restApiId: physicalId.slice(bar + 1),
  };
}

export async function stageReferentRefusal(
  resourceType: string,
  error: unknown,
  physicalId: string,
  ccClient: { config: { region: () => Promise<string> } },
  retried: boolean,
  log: { warn(message: string): void },
  options?: Parameters<typeof stageReferenceRemedy>[2]
): Promise<'retry' | { remedy: string } | undefined> {
  if (!(error instanceof CloudControlOperationFailedError)) return undefined;
  const referent = referentOf(resourceType, physicalId);
  if (referent === undefined) return undefined;
  const refusal = stageReferenceRefusal(error, referent.kind);
  if (refusal === undefined) return undefined;
  const remedy = { remedy: stageReferenceRemedy(referent, refusal, options) };
  if (retried) return remedy;
  const apiGateway = getAwsClients().apiGateway;
  const regionOf = async (client: { config: { region: () => Promise<string> } }) => {
    try {
      return canonicalizeRegion((await client.config.region())?.trim());
    } catch {
      return undefined;
    }
  };
  const ccRegion = await regionOf(ccClient);
  if (ccRegion === undefined || ccRegion === '' || ccRegion !== (await regionOf(apiGateway))) {
    return remedy;
  }
  try {
    return (await detachStackStages(apiGateway, referent, log)) > 0 ? 'retry' : remedy;
  } catch {
    log.warn(
      `Could not detach the stage that uses this ${resourceType} before deleting it; see the delete error.`
    );
    return remedy;
  }
}
