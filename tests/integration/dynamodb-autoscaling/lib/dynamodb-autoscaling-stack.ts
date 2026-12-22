import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';

/**
 *   covers: AWS::DynamoDB::Table
 *   covers: AWS::ApplicationAutoScaling::ScalableTarget
 *   covers: AWS::ApplicationAutoScaling::ScalingPolicy
 */
export class DynamodbAutoscalingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'Table', {
      tableName:
        process.env.CDKD_TEST_RENAME === 'true'
          ? 'cdkd-autoscaling-test-table-b'
          : 'cdkd-autoscaling-test-table',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 5,
      writeCapacity: 5,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const maxCap = process.env.CDKD_TEST_UPDATE === 'true' ? 20 : 10;

    const readScaling = table.autoScaleReadCapacity({
      minCapacity: 5,
      maxCapacity: maxCap,
    });
    readScaling.scaleOnUtilization({ targetUtilizationPercent: 70 });

    const writeScaling = table.autoScaleWriteCapacity({
      minCapacity: 5,
      maxCapacity: maxCap,
    });
    writeScaling.scaleOnUtilization({ targetUtilizationPercent: 70 });

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });

    // CloudFormation's `Ref` of a ScalingPolicy is its ARN alone; cdkd records
    // `<Arn>|<ScalableDimension>`.
    const readPolicy = this.node
      .findAll()
      .find(
        (c): c is appscaling.CfnScalingPolicy =>
          c instanceof appscaling.CfnScalingPolicy && c.node.path.includes('ReadScaling')
      );
    if (!readPolicy) throw new Error('no read-capacity CfnScalingPolicy in the stack');
    new cdk.CfnOutput(this, 'ReadPolicyRef', { value: readPolicy.ref });
  }
}
