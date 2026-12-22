import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import {
  AgentCoreRuntime,
  AgentRuntimeArtifact,
  PlatformVersion,
  Runtime,
} from 'aws-cdk-lib/aws-bedrockagentcore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** verify.sh greps this literal from this file and finds the runtime by it with no state. */
export const RUNTIME_NAME = 'cdkdNoWaitV2Runtime';

/** covers: AWS::BedrockAgentCore::Runtime */
export class NoWaitAgentcoreRuntimeV2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE;
    const runtime = new Runtime(this, 'Runtime', {
      runtimeName: RUNTIME_NAME,
      platformVersion: PlatformVersion.V2,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromCodeAsset({
        path: path.join(__dirname, '../code-agent'),
        runtime: AgentCoreRuntime.PYTHON_3_12,
        entrypoint: ['app.py'],
      }),
      environmentVariables: { PHASE: mode === 'true' ? '2' : mode === 'phase3' ? '3' : '1' },
    });

    new cdk.CfnOutput(this, 'RuntimeId', { value: runtime.agentRuntimeId });
  }
}
