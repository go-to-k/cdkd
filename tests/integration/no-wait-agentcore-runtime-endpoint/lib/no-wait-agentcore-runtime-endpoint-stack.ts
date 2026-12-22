import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import {
  AgentCoreRuntime,
  AgentRuntimeArtifact,
  Runtime,
} from 'aws-cdk-lib/aws-bedrockagentcore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** verify.sh finds the runtime by this name, with no state. */
export const RUNTIME_NAME = 'cdkdNoWaitEndpointRuntime';
export const ENDPOINT_NAME = 'live';

/**
 * covers: AWS::BedrockAgentCore::Runtime
 * covers: AWS::BedrockAgentCore::RuntimeEndpoint
 */
export class NoWaitAgentcoreRuntimeEndpointStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const runtime = new Runtime(this, 'Runtime', {
      runtimeName: RUNTIME_NAME,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromCodeAsset({
        path: path.join(__dirname, '../code-agent'),
        runtime: AgentCoreRuntime.PYTHON_3_12,
        entrypoint: ['app.py'],
      }),
      environmentVariables: { PHASE: process.env.CDKD_TEST_UPDATE === 'true' ? '2' : '1' },
    });
    const endpoint = runtime.addEndpoint(ENDPOINT_NAME);

    new cdk.CfnOutput(this, 'RuntimeId', { value: runtime.agentRuntimeId });
    new cdk.CfnOutput(this, 'EndpointName', { value: endpoint.endpointName });
  }
}
