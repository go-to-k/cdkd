import { GetRestApiCommand } from '@aws-sdk/client-api-gateway';
import type { ApiGatewayProvider } from '../apigateway-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';
import {
  declaredMemberDocument,
  type MemberRead,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import { restApiAsCfn } from './rest-api.js';

export async function settleRestApiPolicy(
  this: ApiGatewayProvider,
  physicalId: string,
  logicalId: string,
  read: Record<string, unknown> | ResourceNotFound | undefined,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const declared = declaredMemberDocument(properties?.['Policy']);
  if (declared === undefined || read === undefined || read === RESOURCE_NOT_FOUND) return read;
  const asMember = (policy: unknown): MemberRead<unknown> =>
    policy === undefined ? 'absent' : { value: policy };
  const policy = await settleDeclaredMember(
    asMember(read['Policy']),
    async () => {
      const resp = await this.apiGatewayClient.send(
        new GetRestApiCommand({ restApiId: physicalId })
      );
      return asMember(restApiAsCfn(resp, properties?.['Policy'])['Policy']);
    },
    (value) => policyDocumentMatchesDeclared(value, declared),
    declared,
    this.ownWriteRereadDelaysMs,
    () => warnUnsettledMember(this.logger, logicalId, 'AWS::ApiGateway::RestApi', 'Policy')
  );
  return typeof policy === 'object' ? { ...read, Policy: policy.value } : read;
}
