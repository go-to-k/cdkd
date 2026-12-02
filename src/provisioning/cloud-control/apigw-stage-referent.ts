import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import {
  detachStackStages,
  stageReferenceRefusal,
  stageReferenceRemedy,
} from '../providers/apigateway/stage-referent-detach.js';
import { CloudControlOperationFailedError } from './shared.js';

/**
 * go-to-k/cdkd#7538: what the Cloud Control delete of an
 * `AWS::ApiGateway::ClientCertificate` does after the handler refused it
 * because a stage references it (`stage-referent-detach.ts`):
 *
 * - `'retry'`: a stage of this stack held it as a kept removal and is now
 *   detached, so the delete is sent once more;
 * - `{ remedy }`: no such stage (or the retry was refused again), so the
 *   refusal stands, extended with the remedy;
 * - `undefined`: not that refusal.
 *
 * The API Gateway client must target the Cloud Control client's region, or
 * nothing is detached.
 */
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
    // The detach failing leaves the original refusal to be reported.
    log.warn(
      `Could not detach the client certificate's stage before deleting it; see the delete error.`
    );
    return remedy;
  }
}
