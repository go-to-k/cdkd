/**
 * go-to-k/cdkd#7977: `AppSyncProvider.readResourceAbsence`, one read per
 * child type keyed on its physical id: `GraphQLSchema` `<apiId>`,
 * `DataSource` `<apiId>|<name>`, `Resolver` `<apiId>|<typeName>|<fieldName>`,
 * `ApiKey` `<apiId>|<apiKeyId>`. A NotFoundException naming the API is a
 * not-found for the child too: the API id is a segment of every id.
 */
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
      // The schema has no existence apart from its API (its delete is a
      // no-op): the API gone means the schema is gone, the API there means it is.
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
      // No GetApiKey exists: a listed key is `false`, the API's own
      // NotFoundException `true`; a listing that lacks the key is no proof.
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
