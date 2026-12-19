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

/** The runtime's name: verify.sh finds it by this, with no state. */
export const RUNTIME_NAME = 'cdkdNoWaitV2Runtime';

/**
 * A PlatformVersion V2 runtime under both of cdkd's wait modes. V2 takes
 * minutes to leave CREATING / UPDATING, so `--no-wait` must return while it
 * is in flight, the default mode must wait for READY, and a destroy that meets
 * it still UPDATING must wait before its delete.
 *
 * A CodeConfiguration (managed Python) runtime: no container image to build.
 * `CDKD_TEST_UPDATE` sets the PHASE environment variable (`true` → 2,
 * `phase3` → 3), so each update mints a new version.
 *
 * covers: AWS::BedrockAgentCore::Runtime
 */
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
