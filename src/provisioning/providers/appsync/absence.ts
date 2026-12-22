import {
  GetDataSourceCommand,
  GetGraphqlApiCommand,
  GetResolverCommand,
  ListApiKeysCommand,
  type AppSyncClient,
} from '@aws-sdk/client-appsync';
import { errorNamed, readAbsenceInRegion, type AbsenceProbe } from '../../resource-absence.js';

const API_ID = /^[A-Za-z0-9]+$/;
const API_KEY_ID = /^[A-Za-z0-9-]+$/;
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

function probeFor(
  client: AppSyncClient,
  physicalId: string,
  resourceType: string
): AbsenceProbe | undefined {
  const parts = physicalId.split('|');
  const [apiId = '', second = '', third = ''] = parts;
  if (!API_ID.test(apiId)) return undefined;
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLSchema':
      if (parts.length !== 1) return undefined;
      return async () => {
        const resp = await client.send(new GetGraphqlApiCommand({ apiId }));
        return resp.graphqlApi?.apiId === apiId ? false : undefined;
      };
    case 'AWS::AppSync::DataSource':
      if (parts.length !== 2 || !GRAPHQL_NAME.test(second)) return undefined;
      return async () => {
        const resp = await client.send(new GetDataSourceCommand({ apiId, name: second }));
        return resp.dataSource?.name === second ? false : undefined;
      };
    case 'AWS::AppSync::Resolver':
      if (parts.length !== 3 || !GRAPHQL_NAME.test(second) || !GRAPHQL_NAME.test(third)) {
        return undefined;
      }
      return async () => {
        const resp = await client.send(
          new GetResolverCommand({ apiId, typeName: second, fieldName: third })
        );
        const r = resp.resolver;
        return r?.typeName === second && r.fieldName === third ? false : undefined;
      };
    case 'AWS::AppSync::ApiKey':
      if (parts.length !== 2 || !API_KEY_ID.test(second)) return undefined;
      // No GetApiKey exists; a key missing from the listing is no proof of absence.
      return async () => {
        let nextToken: string | undefined;
        do {
          const resp = await client.send(
            new ListApiKeysCommand({ apiId, ...(nextToken && { nextToken }) })
          );
          if ((resp.apiKeys ?? []).some((k) => k.id === second)) return false;
          nextToken = resp.nextToken;
        } while (nextToken);
        return undefined;
      };
    default:
      return undefined;
  }
}

export async function readAppSyncAbsence(
  client: AppSyncClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  const probe = probeFor(client, physicalId, resourceType);
  if (!probe) return undefined;
  return readAbsenceInRegion(client, expectedRegion, probe, (error) =>
    errorNamed(error, 'NotFoundException')
  );
}
