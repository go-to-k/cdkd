import * as cdk from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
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
    const addFunction = (name: string): lambda.Function =>
      new lambda.Function(this, `${name}Fn`, {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
      });
    const addTarget = (name: string, fn: lambda.Function): agentcore.GatewayTarget =>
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
    // Moves the target to a new function, and the policy's grant with it; then the deploy fails.
    const move = process.env.CDKD_TEST_FAIL === 'true';
    const orders = addTarget('Orders', addFunction(move ? 'OrdersNext' : 'Orders'));
    if (move) {
      const boom = new ssm.CfnParameter(this, 'Boom', {
        type: 'String',
        value: 'nope',
        allowedPattern: '^[0-9]+$',
      });
      boom.node.addDependency(orders);
    }
    // Both phases have the function, so in phase 2 the update of the existing role's policy is the
    // only fresh write the new target can reach.
    const billing = addFunction('Billing');
    if (process.env.CDKD_TEST_UPDATE === 'true') addTarget('Billing', billing);

    // Writes the first grant beside the first target, so the create always outruns it.
    gateway.role.node.findChild('DefaultPolicy').node.addDependency(gateway.node.defaultChild!);
  }
}
