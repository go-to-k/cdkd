import * as cdk from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * covers: AWS::BedrockAgentCore::Gateway, AWS::BedrockAgentCore::GatewayTarget
 */
export class AgentcoreGatewayRolePropagationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const gateway = new agentcore.Gateway(this, 'Gateway', {
      authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
    });
    const addTarget = (name: string): void => {
      const fn = new lambda.Function(this, `${name}Fn`, {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
      });
      gateway.addLambdaTarget(`${name}Target`, {
        gatewayTargetName: name.toLowerCase(),
        lambdaFunction: fn,
        toolSchema: agentcore.ToolSchema.fromInline([
          {
            name: 'get',
            description: 'get',
            inputSchema: { type: agentcore.SchemaDefinitionType.OBJECT, properties: {} },
          },
        ]),
      });
    };
    addTarget('Orders');
    // Adds a grant to the existing role's policy beside the target that needs it.
    if (process.env.CDKD_TEST_UPDATE === 'true') addTarget('Billing');

    // Writes the first grant beside the first target, so the create always outruns it.
    gateway.role.node.findChild('DefaultPolicy').node.addDependency(gateway.node.defaultChild!);
  }
}
