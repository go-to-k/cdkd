import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import {
  Runtime,
  AgentRuntimeArtifact,
  AgentCoreRuntime,
  RuntimeAuthorizerConfiguration,
  RuntimeCustomClaim,
  ProtocolType,
} from 'aws-cdk-lib/aws-bedrockagentcore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalInvokeAgentCoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new Runtime(this, 'EchoAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      environmentVariables: { GREETING: 'hello-from-agent' },
    });

    // The discovery URL is deliberately unreachable, so token verification falls back to accept +
    // warn offline; a missing token is still rejected.
    new Runtime(this, 'ProtectedAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      environmentVariables: { GREETING: 'hello-from-agent' },
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingJWT(
        'https://127.0.0.1:1/.well-known/openid-configuration',
        ['client-9'],
        ['aud-1']
      ),
    });

    new Runtime(this, 'McpAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../mcp-agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      protocolConfiguration: ProtocolType.MCP,
    });

    new Runtime(this, 'ProtectedAgentClaims', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      environmentVariables: { GREETING: 'hello-from-agent' },
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingJWT(
        'https://127.0.0.1:1/.well-known/openid-configuration',
        ['client-9'],
        ['aud-1'],
        ['read', 'write'],
        [
          RuntimeCustomClaim.withStringValue('department', 'engineering'),
          RuntimeCustomClaim.withStringArrayValue('groups', ['admins']),
        ]
      ),
    });

    new Runtime(this, 'CodeAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromCodeAsset({
        path: path.join(__dirname, '../code-agent'),
        runtime: AgentCoreRuntime.PYTHON_3_12,
        entrypoint: ['app.py'],
      }),
      environmentVariables: { GREETING: 'hello-from-code' },
    });

    new Runtime(this, 'A2aAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../a2a-agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      protocolConfiguration: ProtocolType.A2A,
    });

    new Runtime(this, 'AguiAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agui-agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      protocolConfiguration: ProtocolType.AGUI,
    });
  }
}
