import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * GuardedQueue's partial tag sits in a never-resolved Fn::If arm on purpose: pre-flight must let
 * it deploy.
 */
export class NestedRequiredStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.CfnQueue(this, 'Queue', {
      queueName: 'cdkd-nested-required-queue',
      tags: [{ key: 'owner', value: 'cdkd' }],
    });
    if (process.env.CDKD_TEST_PARTIAL === 'true') {
      queue.addPropertyOverride('Tags', [{ Key: 'owner' }]);
      // Raw L1 so synthesis preserves empty blocks and array positions.
      new cdk.CfnResource(this, 'Gateway', {
        type: 'AWS::BedrockAgentCore::Gateway',
        properties: {
          AuthorizerType: 'CUSTOM_JWT',
          Name: 'cdkd-nested-required-gateway',
          RoleArn: cdk.Fn.sub('arn:${AWS::Partition}:iam::${AWS::AccountId}:role/cdkd-nested-required-invalid'),
          AuthorizerConfiguration: {
            CustomJWTAuthorizer: {
              CertificateConfigurations: [{ S3: {} }, { SecretsManager: {} }],
              CustomClaims: [{}, { AuthorizingClaimMatchValue: {} }],
              PrivateEndpoint: { ManagedVpcResource: {} },
            },
          },
          InterceptorConfigurations: [{ InterceptionPoints: ['REQUEST'], Interceptor: { Lambda: {} } }],
        },
      });
    }
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const never = new cdk.CfnCondition(this, 'Never', {
      expression: cdk.Fn.conditionEquals(cdk.Aws.REGION, 'nowhere-1'),
    });
    const guarded = new sqs.CfnQueue(this, 'GuardedQueue', {
      queueName: 'cdkd-nested-required-guarded',
    });
    guarded.addPropertyOverride(
      'Tags',
      cdk.Fn.conditionIf(never.logicalId, [{ Key: 'owner' }], [{ Key: 'owner', Value: 'guarded' }])
    );
    guarded.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
