import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/**
 * AWS refuses to delete a pool that has a domain, so replacing this one always fails.
 *
 * covers: AWS::Cognito::UserPool
 * covers: AWS::Cognito::UserPoolDomain
 */
export class CognitoDomainReplaceRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', {
      signInAliases:
        process.env.CDKD_TEST_UPDATE === 'true' ? { email: true } : { username: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    pool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `cdkd-pool-revert-${this.account}` },
    });
    new cdk.CfnOutput(this, 'PoolId', { value: pool.userPoolId });
  }
}
