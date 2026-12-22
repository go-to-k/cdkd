import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

export class DriftRotationScheduleRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'Secret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const rotation = new lambda.Function(this, 'Rotation', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      logGroup: new logs.LogGroup(this, 'RotationLogs', {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        retention: logs.RetentionDays.ONE_DAY,
      }),
    });
    secret.addRotationSchedule('Schedule', {
      rotationLambda: rotation,
      automaticallyAfter: cdk.Duration.days(60),
      rotateImmediatelyOnUpdate: false,
    });
  }
}
