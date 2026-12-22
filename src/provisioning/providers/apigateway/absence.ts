import {
  GetMethodCommand,
  GetRestApiCommand,
  type APIGatewayClient,
} from '@aws-sdk/client-api-gateway';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

const MINTED_ID = /^[A-Za-z0-9]+$/;
const HTTP_METHOD = /^[A-Za-z]+$/;

const isNotFound = (error: unknown): boolean => errorNamed(error, 'NotFoundException');

export async function readApiGatewayAbsence(
  client: APIGatewayClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  if (resourceType === 'AWS::ApiGateway::RestApi') {
    if (!MINTED_ID.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      client,
      expectedRegion,
      async () => {
        const resp = await client.send(new GetRestApiCommand({ restApiId: physicalId }));
        return resp.id === physicalId ? false : undefined;
      },
      isNotFound
    );
  }
  if (resourceType === 'AWS::ApiGateway::Method') {
    const parts = physicalId.split('|');
    if (parts.length !== 3) return undefined;
    const [restApiId, resourceId, httpMethod] = parts as [string, string, string];
    if (
      !MINTED_ID.test(restApiId) ||
      !MINTED_ID.test(resourceId) ||
      !HTTP_METHOD.test(httpMethod)
    ) {
      return undefined;
    }
    return readAbsenceInRegion(
      client,
      expectedRegion,
      async () => {
        const resp = await client.send(new GetMethodCommand({ restApiId, resourceId, httpMethod }));
        return resp.httpMethod?.toUpperCase() === httpMethod.toUpperCase() ? false : undefined;
      },
      isNotFound
    );
  }
  return undefined;
}
