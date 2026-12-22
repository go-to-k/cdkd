import * as cdk from 'aws-cdk-lib';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

export class RemoteNestedStackRefusalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { secretName: string }) {
    super(scope, id, props);

    const secret = new sm.Secret(this, 'S', {
      secretName: props.secretName,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'u' }),
        generateStringKey: 'password',
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    secret.addRotationSchedule('Rot', {
      hostedRotation: sm.HostedRotation.mysqlSingleUser(),
      automaticallyAfter: cdk.Duration.days(30),
    });
  }
}
