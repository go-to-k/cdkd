/**
 * go-to-k/cdkd#7977: `ApiGatewayV2Provider.readResourceAbsence`. Only `Api`
 * (`<apiId>`) is read: the `Authorizer` / `Integration` / `Route` / `Stage`
 * ids omit the ApiId every Get* call requires.
 */
import { GetApiCommand, type ApiGatewayV2Client } from '@aws-sdk/client-apigatewayv2';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

const MINTED_ID = /^[A-Za-z0-9]+$/;

export async function readApiGatewayV2Absence(
  client: ApiGatewayV2Client,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::ApiGatewayV2::Api' || !MINTED_ID.test(physicalId)) return undefined;
  return readAbsenceInRegion(
    client,
    expectedRegion,
    async () => {
      const resp = await client.send(new GetApiCommand({ ApiId: physicalId }));
      return resp.ApiId === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'NotFoundException')
  );
}
