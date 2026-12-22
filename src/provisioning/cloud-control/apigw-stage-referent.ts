import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import {
  detachStackStages,
  stageReferenceRefusal,
  stageReferenceRemedy,
} from '../providers/apigateway/stage-referent-detach.js';
import { CloudControlOperationFailedError } from './shared.js';

export async function clientCertificateRefusal(
  error: unknown,
  physicalId: string,
  ccClient: { config: { region: () => Promise<string> } },
  retried: boolean,
  log: { warn(message: string): void }
): Promise<'retry' | { remedy: string } | undefined> {
  if (!(error instanceof CloudControlOperationFailedError)) return undefined;
  const refusal = stageReferenceRefusal(error, 'certificate');
  if (refusal === undefined) return undefined;
  const referent = { kind: 'certificate', id: physicalId } as const;
  const remedy = { remedy: stageReferenceRemedy(referent, refusal) };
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
      `Could not detach the client certificate's stage before deleting it; see the delete error.`
    );
    return remedy;
  }
}
