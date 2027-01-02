import type { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import type { ApiGatewayV2Client } from '@aws-sdk/client-apigatewayv2';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import type { HoldingStage, StageCalls } from './stage-referent-detach.js';

export async function webSocketClient(client: APIGatewayClient): Promise<ApiGatewayV2Client> {
  const { ApiGatewayV2Client } = await import('@aws-sdk/client-apigatewayv2');
  return new ApiGatewayV2Client({
    ...ambientClientDefaults(),
    region: await client.config.region(),
  });
}

export async function webSocketStageCalls(
  client: ApiGatewayV2Client,
  stage: HoldingStage
): Promise<StageCalls> {
  const { GetStageCommand, UpdateStageCommand } = await import('@aws-sdk/client-apigatewayv2');
  const address = { ApiId: stage.apiId, StageName: stage.stageName };
  return {
    held: async () => (await client.send(new GetStageCommand(address))).ClientCertificateId,
    detach: async () => {
      await client.send(new UpdateStageCommand({ ...address, ClientCertificateId: '' }));
    },
  };
}
